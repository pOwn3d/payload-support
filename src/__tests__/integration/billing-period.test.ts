import { describe, it, expect, beforeAll } from 'vitest'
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

async function ticket(createdAt: string, data: Record<string, unknown> = {}) {
  const doc = await payload.create({
    collection: 'tickets',
    data: { subject: `billing-${++seq}`, client: clientId, status: 'open', priority: 'normal', createdAt, ...data } as never,
    overrideAccess: true,
  })
  return doc as unknown as { id: number; ticketNumber: string; createdAt: string }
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
