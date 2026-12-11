import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload, Users, Media } from './buildTestPayload'
import { createBillingEndpoint } from '../../endpoints/billing'
import { createInvoiceEndpoint } from '../../endpoints/invoice'
import { resolveSlugs } from '../../utils/slugs'

const slugs = resolveSlugs({ users: 'users' })
const PW = 'test-pw-12345'

/**
 * Amounts billed to a client for a period. Every expected figure below is worked
 * out by hand. Each test uses its own months so tickets never leak between tests.
 */

let payload: Payload
let admin: Record<string, unknown>
let clientId: number | string
let seq = 0

beforeAll(async () => {
  payload = await buildTestPayload(
    { capabilities: { volunteering: true }, projectCollectionSlug: 'projects' },
    { collections: [Users, Media, { slug: 'projects', fields: [{ name: 'name', type: 'text' }] }] },
  )
  admin = (await payload.create({ collection: 'users', data: { email: 'bill-admin@example.com', password: PW } as never, overrideAccess: true })) as never
  clientId = (await payload.create({ collection: 'support-clients', data: { email: 'bill@example.com', password: PW, firstName: 'B', lastName: 'L', company: 'ACME Corp' }, overrideAccess: true })).id
}, 60_000)

type Doc = { id: number; ticketNumber: string; createdAt: string; fixedAmountBilledAt?: string | null }

async function create(createdAt: string, data: Record<string, unknown> = {}) {
  const doc = await payload.create({
    collection: 'tickets',
    data: { subject: `billing-${++seq}`, client: clientId, status: 'open', priority: 'normal', createdAt, ...data } as never,
    overrideAccess: true,
  })
  return doc as unknown as Doc
}

async function update(id: number, data: Record<string, unknown>) {
  return (await payload.update({ collection: 'tickets', id, data: data as never, overrideAccess: true })) as unknown as Doc
}

/** A ticket as recorded before the billing date existed: its amount carries none. */
async function ticket(createdAt: string, data: Record<string, unknown> = {}) {
  const doc = await create(createdAt, data)
  return doc.fixedAmountBilledAt ? update(doc.id, { fixedAmountBilledAt: null }) : doc
}

async function entry(ticketId: number, date: string, duration: number, billable = true) {
  await payload.create({ collection: 'time-entries', data: { ticket: ticketId, date, duration, billable } as never, overrideAccess: true })
}

function call(factory: typeof createBillingEndpoint, query: string) {
  const req = { payload, user: { ...admin, collection: 'users' }, url: `http://localhost/api/support/billing?${query}`, headers: new Headers({}) }
  return (factory(slugs).handler as (r: unknown) => Promise<Response>)(req)
}

interface Report {
  groups: Array<{
    totalMinutes: number
    totalBilledAmount: number
    tickets: Array<{ id: number; totalMinutes: number; hourlyMinutes: number; billedAmount: number | null; isFlat: boolean; hasNoTimeEntries: boolean }>
  }>
  grandTotalMinutes: number
  grandTotalBilledAmount: number
  ticketsWithoutTime: number
}

async function report(query: string): Promise<Report> {
  const res = await call(createBillingEndpoint, query)
  expect(res.status).toBe(200)
  return res.json() as Promise<Report>
}

const rowsOf = (r: Report) => r.groups.flatMap((g) => g.tickets)
const rowOf = (r: Report, id: number) => rowsOf(r).find((t) => t.id === id)

/** Footer of the HTML invoice: line count, time and amount. */
async function invoice(query: string) {
  const res = await call(createInvoiceEndpoint, query)
  expect(res.status).toBe(200)
  const html = await res.text()
  const foot = /Total \((\d+) tickets?\)<\/td><td[^>]*>([^<]+)<\/td><td[^>]*>([^<]+)<\/td>/.exec(html)!
  return { html, count: Number(foot[1]), time: foot[2], amount: foot[3] }
}

describe('B1: the period is made of whole calendar days', () => {
  it('counts an entry of the last day, without a tz parameter', async () => {
    const t = await ticket('2024-01-02T09:00:00.000Z')
    await entry(t.id, '2024-01-31T14:00:00.000Z', 90)

    const r = await report('from=2024-01-01&to=2024-01-31')
    expect(rowOf(r, t.id)!.totalMinutes).toBe(90)
    expect((await invoice('from=2024-01-01&to=2024-01-31')).time).toBe('1h30')
  })

  it('draws the day boundaries in the requested time zone', async () => {
    const t = await ticket('2024-03-02T09:00:00.000Z')
    await entry(t.id, '2024-03-31T22:30:00.000Z', 10) // 1 April 00:30 in Paris (UTC+2)
    await entry(t.id, '2024-04-30T14:00:00.000Z', 20) // last day, both zones
    await entry(t.id, '2024-04-30T22:30:00.000Z', 40) // 1 May 00:30 in Paris

    const paris = await report('from=2024-04-01&to=2024-04-30&tz=Europe/Paris')
    expect(rowOf(paris, t.id)!.totalMinutes).toBe(30) // 10 + 20
    const utc = await report('from=2024-04-01&to=2024-04-30&tz=UTC')
    expect(rowOf(utc, t.id)!.totalMinutes).toBe(60) // 20 + 40
  })

  it('finds local midnight on a daylight saving day', async () => {
    // Sydney leaves summer time on 1 April 2018: that day starts at 13:00 UTC the day before.
    const t = await ticket('2018-01-02T09:00:00.000Z')
    await entry(t.id, '2018-03-31T13:30:00.000Z', 25)
    expect(rowOf(await report('from=2018-04-01&to=2018-04-01&tz=Australia/Sydney'), t.id)!.totalMinutes).toBe(25)
  })

  it('covers a one-day period', async () => {
    const t = await ticket('2024-06-01T09:00:00.000Z')
    await entry(t.id, '2024-06-15T00:00:00.000Z', 15)
    await entry(t.id, '2024-06-15T18:00:00.000Z', 25)
    await entry(t.id, '2024-06-16T12:00:00.000Z', 100)

    const r = await report('from=2024-06-15&to=2024-06-15&tz=UTC')
    expect(r.grandTotalMinutes).toBe(40)
  })

  it('refuses a date or a time zone it cannot read', async () => {
    for (const query of ['from=nope&to=2024-01-31', 'from=2024-02-30&to=2024-03-01', 'from=2024-01-01&to=2024-01-31&tz=Mars/Base']) {
      expect((await call(createBillingEndpoint, query)).status).toBe(400)
      expect((await call(createInvoiceEndpoint, query)).status).toBe(400)
    }
  })
})

describe('B2: tickets are picked from the time entries of the period', () => {
  it('bills a ticket modified after the period, not one without an entry', async () => {
    // Created before the period and last modified today: only the entry links it to the period.
    const worked = await ticket('2024-08-01T09:00:00.000Z')
    await entry(worked.id, '2024-09-10T10:00:00.000Z', 45)
    const idle = await ticket('2024-09-05T09:00:00.000Z')

    const inv = await invoice('from=2024-09-01&to=2024-09-30')
    expect(inv.html).toContain(worked.ticketNumber)
    expect(inv.html).not.toContain(idle.ticketNumber)
    expect(inv).toMatchObject({ count: 1, time: '0h45', amount: '0.00 €' })

    const r = await report('from=2024-09-01&to=2024-09-30')
    expect(rowOf(r, worked.id)!.totalMinutes).toBe(45)
    // The pre-billing view still flags it, so forgotten time can be spotted.
    expect(rowOf(r, idle.id)).toMatchObject({ totalMinutes: 0, billedAmount: null, hasNoTimeEntries: true })
    expect(r.ticketsWithoutTime).toBe(1)
  })
})

describe('B3: only what the period owes', () => {
  it('leaves out non-billable tickets, non-billable entries and volunteer work', async () => {
    const billable = await ticket('2024-10-01T09:00:00.000Z')
    await entry(billable.id, '2024-10-05T10:00:00.000Z', 60)
    await entry(billable.id, '2024-10-06T10:00:00.000Z', 30, false)
    const free = await ticket('2024-10-01T09:00:00.000Z', { billable: false, billedAmount: 999 })
    await entry(free.id, '2024-10-05T10:00:00.000Z', 120)
    const gift = await ticket('2024-10-01T09:00:00.000Z', { volunteer: true, billingType: 'flat', flatRateAmount: 777 })
    await entry(gift.id, '2024-10-05T10:00:00.000Z', 15)

    const inv = await invoice('from=2024-10-01&to=2024-10-31')
    expect(inv).toMatchObject({ count: 1, time: '1h00', amount: '0.00 €' })
    const r = await report('from=2024-10-01&to=2024-10-31')
    expect(r.grandTotalMinutes).toBe(60)
    expect(r.grandTotalBilledAmount).toBe(0)
  })

  it('bills a flat rate at its amount, and a recorded billedAmount over it', async () => {
    const flat = await ticket('2024-11-01T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 500 })
    await entry(flat.id, '2024-11-05T10:00:00.000Z', 30)
    const adjusted = await ticket('2024-11-01T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 200, billedAmount: 180 })
    await entry(adjusted.id, '2024-11-05T10:00:00.000Z', 60)

    // 500 + 180 = 680
    expect(await invoice('from=2024-11-01&to=2024-11-30')).toMatchObject({ count: 2, time: '1h30', amount: '680.00 €' })
    const r = await report('from=2024-11-01&to=2024-11-30')
    expect(rowOf(r, flat.id)).toMatchObject({ isFlat: true, billedAmount: 500 })
    expect(r.grandTotalBilledAmount).toBe(680)
  })

  it('prices a flat ticket without any amount at 0, never by the hour', async () => {
    const t = await ticket('2024-12-01T09:00:00.000Z', { billingType: 'flat' })
    await entry(t.id, '2024-12-05T10:00:00.000Z', 60)

    expect(await invoice('from=2024-12-01&to=2024-12-31')).toMatchObject({ count: 1, time: '1h00', amount: '0.00 €' })
    expect(rowOf(await report('from=2024-12-01&to=2024-12-31'), t.id)).toMatchObject({ isFlat: true, billedAmount: 0 })
  })

  it('lets a billedAmount of 0 on a flat ticket win over its flat rate', async () => {
    const t = await ticket('2018-06-01T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 500, billedAmount: 0 })
    await entry(t.id, '2018-06-05T10:00:00.000Z', 60)
    expect(await invoice('from=2018-06-01&to=2018-06-30')).toMatchObject({ count: 1, amount: '0.00 €' })
  })

  it('counts a billedAmount once over two successive periods', async () => {
    const t = await ticket('2025-01-02T09:00:00.000Z', { billedAmount: 300 })
    await entry(t.id, '2025-01-10T10:00:00.000Z', 60)
    await entry(t.id, '2025-02-10T10:00:00.000Z', 120)

    expect(await invoice('from=2025-01-01&to=2025-01-31')).toMatchObject({ time: '1h00', amount: '300.00 €' })
    expect(await invoice('from=2025-02-01&to=2025-02-28')).toMatchObject({ time: '2h00', amount: '0.00 €' })

    const feb = await report('from=2025-02-01&to=2025-02-28')
    // Hourly ticket: the recorded amount was January's, February is charged by the hour.
    expect(rowOf(feb, t.id)).toMatchObject({ isFlat: false, billedAmount: null, totalMinutes: 120, hourlyMinutes: 120 })
    expect(feb.grandTotalBilledAmount).toBe(0)
  })

  it('lets a billedAmount cover one month of an hourly ticket, the later ones being hourly', async () => {
    const t = await ticket('2020-01-02T09:00:00.000Z', { billedAmount: 300 })
    await entry(t.id, '2020-01-10T10:00:00.000Z', 60)
    await entry(t.id, '2020-01-20T10:00:00.000Z', 30)
    await entry(t.id, '2020-01-31T23:30:00.000Z', 15) // 1 February 00:30 in Paris
    await entry(t.id, '2020-02-10T10:00:00.000Z', 120)
    const row = async (from: string, to: string, tz = 'UTC') => rowOf(await report(`from=${from}&to=${to}&tz=${tz}`), t.id)

    expect(await row('2020-01-01', '2020-01-31')).toMatchObject({ billedAmount: 300, totalMinutes: 105, hourlyMinutes: 0 })
    // Second half of the covered month: nothing more to charge.
    expect(await row('2020-01-15', '2020-01-31')).toMatchObject({ billedAmount: null, totalMinutes: 45, hourlyMinutes: 0 })
    // A quarter owes what its months owe: 300 for January, then February's 120 minutes by the hour.
    expect(await row('2020-01-01', '2020-03-31')).toMatchObject({ billedAmount: 300, totalMinutes: 225, hourlyMinutes: 120 })
    // The month is the one of the requested time zone: in Paris the 15 minutes are February's.
    expect(await row('2020-01-01', '2020-03-31', 'Europe/Paris')).toMatchObject({ billedAmount: 300, hourlyMinutes: 135 })
    expect(await row('2020-02-01', '2020-02-29', 'Europe/Paris')).toMatchObject({ billedAmount: null, hourlyMinutes: 135 })
    // The invoice has no hourly rate: it carries the recorded amount only.
    expect(await invoice('from=2020-01-01&to=2020-03-31&tz=UTC')).toMatchObject({ time: '3h45', amount: '300.00 €' })
  })

  it('takes the month of the earliest work, whatever the order it was logged in', async () => {
    const t = await ticket('2017-01-02T09:00:00.000Z', { billedAmount: 300 })
    await entry(t.id, '2017-02-10T10:00:00.000Z', 10)
    await entry(t.id, '2017-01-10T10:00:00.000Z', 20) // backdated, logged second
    await entry(t.id, '2017-02-20T10:00:00.000Z', 40)
    // January is the covered month, so the second half of February is hourly.
    expect(rowOf(await report('from=2017-02-15&to=2017-02-28&tz=UTC'), t.id)).toMatchObject({ billedAmount: null, hourlyMinutes: 40 })
  })

  it('never charges a flat ticket by the hour in later months', async () => {
    const t = await ticket('2019-01-02T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 400 })
    await entry(t.id, '2019-01-10T10:00:00.000Z', 60)
    await entry(t.id, '2019-02-10T10:00:00.000Z', 90)
    expect(rowOf(await report('from=2019-01-01&to=2019-03-31&tz=UTC'), t.id)).toMatchObject({ billedAmount: 400, hourlyMinutes: 0 })
    expect(rowOf(await report('from=2019-02-01&to=2019-02-28&tz=UTC'), t.id)).toMatchObject({ billedAmount: null, hourlyMinutes: 0 })
  })

  it('counts a flat rate on its first billable work, even if the ticket is older', async () => {
    const t = await ticket('2025-03-20T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 400 })
    await entry(t.id, '2025-03-25T10:00:00.000Z', 10, false)
    await entry(t.id, '2025-04-03T10:00:00.000Z', 60)

    expect(await invoice('from=2025-03-01&to=2025-03-31')).toMatchObject({ count: 0, amount: '0.00 €' })
    expect(await invoice('from=2025-04-01&to=2025-04-30')).toMatchObject({ count: 1, amount: '400.00 €' })
  })

  it('counts a flat rate without any time entry in its creation period only', async () => {
    const t = await ticket('2025-06-12T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 250 })

    expect(await invoice('from=2025-06-01&to=2025-06-30')).toMatchObject({ count: 1, time: '0h00', amount: '250.00 €' })
    expect(await invoice('from=2025-07-01&to=2025-07-31')).toMatchObject({ count: 0, amount: '0.00 €' })
    expect((await report('from=2025-06-01&to=2025-06-30')).grandTotalBilledAmount).toBe(250)
    expect(t.createdAt).toBe('2025-06-12T09:00:00.000Z')
  })
})

describe('pre-billing view: tickets merely active in the period', () => {
  it('does not move a flat rate to the period where the ticket is only edited', async () => {
    const t = await ticket('2021-01-02T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 90 })
    const today = new Date().toISOString().slice(0, 10) // its updatedAt
    const r = await report(`from=${today}&to=${today}&tz=UTC`)
    expect(rowOf(r, t.id)).toMatchObject({ billedAmount: null, isFlat: true, hasNoTimeEntries: true })
  })

  it('does not report time as forgotten when only non-billable time was logged', async () => {
    const t = await ticket('2021-03-02T09:00:00.000Z')
    await entry(t.id, '2021-03-05T10:00:00.000Z', 20, false)
    const r = await report('from=2021-03-01&to=2021-03-31')
    expect(rowOf(r, t.id)).toBeUndefined()
    expect(r.ticketsWithoutTime).toBe(0)
  })
})

describe('empty period', () => {
  it('returns zero totals and empty lists', async () => {
    expect(await report('from=2023-01-01&to=2023-01-31')).toEqual({ groups: [], grandTotalMinutes: 0, grandTotalBilledAmount: 0, ticketsWithoutTime: 0 })
    expect(await invoice('from=2023-01-01&to=2023-01-31')).toMatchObject({ count: 0, time: '0h00', amount: '0.00 €' })
    const pdf = await call(createInvoiceEndpoint, 'from=2023-01-01&to=2023-01-31&format=pdf')
    expect(pdf.headers.get('content-type')).toMatch(/application\/pdf/)
  })

  it('keeps to the requested project, down to one without time entries', async () => {
    const busy = await payload.create({ collection: 'projects' as never, data: { name: 'Busy' } as never })
    const quiet = await payload.create({ collection: 'projects' as never, data: { name: 'Quiet' } as never })
    const t = await ticket('2022-01-02T09:00:00.000Z', { project: busy.id })
    await entry(t.id, '2022-02-10T10:00:00.000Z', 30)

    expect((await report(`from=2022-02-01&to=2022-02-28&projectId=${busy.id}`)).grandTotalMinutes).toBe(30)
    expect((await report(`from=2022-02-01&to=2022-02-28&projectId=${quiet.id}`)).groups).toEqual([])
    expect(await invoice(`from=2022-02-01&to=2022-02-28&projectId=${quiet.id}`)).toMatchObject({ count: 0, amount: '0.00 €' })
  })
})

describe('B3: a fixed amount is billed on its recorded date', () => {
  // Only the clock is faked: it is what dates an amount when it is typed in.
  const on = (instant: string) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(instant))
  }
  afterEach(() => { vi.useRealTimers() })

  const month = (m: string) => {
    const [y, n] = m.split('-').map(Number)
    return `from=${m}-01&to=${m}-${new Date(Date.UTC(y, n, 0)).getUTCDate()}&tz=UTC`
  }

  it('does not bill it again when time is logged later', async () => {
    on('2010-01-28T09:00:00.000Z')
    const t = await create('2010-01-28T09:00:00.000Z', { billedAmount: 300 })
    expect(await invoice(month('2010-01'))).toMatchObject({ count: 1, amount: '300.00 €' })

    await entry(t.id, '2010-02-03T10:00:00.000Z', 60)
    expect(await invoice(month('2010-02'))).toMatchObject({ amount: '0.00 €' })
    expect(rowOf(await report(month('2010-02')), t.id)).toMatchObject({ billedAmount: null, hourlyMinutes: 60 })
    expect(await invoice(month('2010-01'))).toMatchObject({ count: 1, amount: '300.00 €' })
    expect(rowOf(await report(month('2010-01')), t.id)).toMatchObject({ billedAmount: 300 })
  })

  it('bills an amount typed in later on a ticket worked on before', async () => {
    const t = await create('2011-01-02T09:00:00.000Z')
    await entry(t.id, '2011-01-10T10:00:00.000Z', 60)
    expect(await invoice(month('2011-01'))).toMatchObject({ amount: '0.00 €' })

    await entry(t.id, '2011-03-10T10:00:00.000Z', 30)
    on('2011-03-20T09:00:00.000Z')
    await update(t.id, { billedAmount: 900 })
    expect(await invoice(month('2011-03'))).toMatchObject({ count: 1, amount: '900.00 €' })
    // The amount covers March; January stays charged by the hour, as it was.
    expect(rowOf(await report(month('2011-03')), t.id)).toMatchObject({ billedAmount: 900, hourlyMinutes: 0 })
    expect(await invoice(month('2011-01'))).toMatchObject({ amount: '0.00 €' })
    expect(rowOf(await report(month('2011-01')), t.id)).toMatchObject({ billedAmount: null, hourlyMinutes: 60 })
  })

  it('bills an amount typed in later on a ticket without any time entry', async () => {
    const t = await create('2012-01-05T09:00:00.000Z')
    on('2012-03-15T09:00:00.000Z')
    await update(t.id, { billedAmount: 400 })

    expect(await invoice(month('2012-03'))).toMatchObject({ count: 1, time: '0h00', amount: '400.00 €' })
    expect(rowOf(await report(month('2012-03')), t.id)).toMatchObject({ billedAmount: 400 })
    expect(await invoice(month('2012-01'))).toMatchObject({ count: 0, amount: '0.00 €' })
  })

  it('dates a flat price too, and follows the date when it is changed', async () => {
    on('2013-02-10T09:00:00.000Z')
    const t = await create('2013-01-02T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 500 })
    expect(t.fixedAmountBilledAt).toBe('2013-02-10T09:00:00.000Z')

    await update(t.id, { fixedAmountBilledAt: '2013-04-30T12:00:00.000Z' })
    expect(await invoice(month('2013-02'))).toMatchObject({ count: 0 })
    expect(await invoice(month('2013-04'))).toMatchObject({ count: 1, amount: '500.00 €' })
  })

  it('keeps a date given with the amount, read in the requested time zone', async () => {
    const t = await create('2014-01-02T09:00:00.000Z', { billedAmount: 120, fixedAmountBilledAt: '2014-03-31T22:30:00.000Z' })
    expect(rowOf(await report('from=2014-04-01&to=2014-04-30&tz=Europe/Paris'), t.id)).toMatchObject({ billedAmount: 120 })
    expect(rowOf(await report('from=2014-03-01&to=2014-03-31&tz=UTC'), t.id)).toMatchObject({ billedAmount: 120 })
  })

  it('keeps the date when the amount is corrected or the ticket edited', async () => {
    on('2015-01-15T09:00:00.000Z')
    const t = await create('2015-01-02T09:00:00.000Z', { billedAmount: 300 })
    on('2015-03-15T09:00:00.000Z')
    expect((await update(t.id, { billedAmount: 320 })).fixedAmountBilledAt).toBe('2015-01-15T09:00:00.000Z')
    expect((await update(t.id, { priority: 'high' })).fixedAmountBilledAt).toBe('2015-01-15T09:00:00.000Z')
    expect(await invoice(month('2015-03'))).toMatchObject({ count: 0, amount: '0.00 €' })
  })

  it('forgets the date with the amount, and dates the next one anew', async () => {
    on('2009-01-15T09:00:00.000Z')
    const t = await create('2009-01-02T09:00:00.000Z', { billedAmount: 300 })
    expect((await update(t.id, { billedAmount: null })).fixedAmountBilledAt ?? null).toBeNull()
    on('2009-03-15T09:00:00.000Z')
    expect((await update(t.id, { billedAmount: 200 })).fixedAmountBilledAt).toBe('2009-03-15T09:00:00.000Z')
  })

  it('never dates an amount recorded before the date existed', async () => {
    const t = await ticket('2008-01-02T09:00:00.000Z', { billedAmount: 300 })
    on('2008-03-15T09:00:00.000Z')
    for (const data of [{ priority: 'high' }, { billedAmount: 310 }]) {
      expect((await update(t.id, data)).fixedAmountBilledAt ?? null).toBeNull()
    }
    // Same rule as before: the creation period of a ticket without time.
    expect(await invoice(month('2008-01'))).toMatchObject({ count: 1, amount: '310.00 €' })
    expect(await invoice(month('2008-03'))).toMatchObject({ count: 0 })
  })

  it('keeps a date set before the amount was typed', async () => {
    const t = await create('2006-01-02T09:00:00.000Z', { fixedAmountBilledAt: '2006-02-15T12:00:00.000Z' })
    on('2006-05-15T09:00:00.000Z')
    expect((await update(t.id, { billedAmount: 80 })).fixedAmountBilledAt).toBe('2006-02-15T12:00:00.000Z')
  })

  it('keeps the date when only the billing type is switched back and forth', async () => {
    on('2005-01-15T09:00:00.000Z')
    const t = await create('2005-01-02T09:00:00.000Z', { billingType: 'flat', flatRateAmount: 500 })
    on('2005-03-15T09:00:00.000Z')
    await update(t.id, { billingType: 'hourly' })
    expect((await update(t.id, { billingType: 'flat' })).fixedAmountBilledAt).toBe('2005-01-15T09:00:00.000Z')
  })

  it('does not copy the date to a duplicated ticket', async () => {
    const t = await create('2007-01-02T09:00:00.000Z', { billedAmount: 50, fixedAmountBilledAt: '2007-01-15T12:00:00.000Z' })
    on('2007-05-15T09:00:00.000Z')
    const copy = (await payload.duplicate({ collection: 'tickets', id: t.id, data: { ticketNumber: `DUP-${t.id}` } as never, overrideAccess: true })) as unknown as Doc
    expect(copy.fixedAmountBilledAt).toBe('2007-05-15T09:00:00.000Z')
  })
})
