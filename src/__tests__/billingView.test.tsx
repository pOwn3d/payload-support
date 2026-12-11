// @vitest-environment happy-dom
/** Pre-billing view, driven through the real component. Amounts are worked out by hand. */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../components/TicketConversation/hooks/useTranslation', () => {
  const value = { t: (key: string) => key, locale: 'fr', setLocale: () => {} }
  return { useTranslation: () => value }
})

import { BillingClient } from '../views/BillingView/client'

const initialTz = process.env.TZ
let root: Root
let host: HTMLDivElement
let billingUrls: string[]
let copied: string
let response: unknown

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  billingUrls = []
  copied = ''
  response = null
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/support/billing')) {
      billingUrls.push(url)
      return { ok: true, json: async () => response }
    }
    return { ok: true, json: async () => ({ docs: [] }) }
  }))
  vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async (text: string) => { copied = text })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  process.env.TZ = initialTz
})

const mount = () => act(async () => { root.render(<BillingClient />) })
const click = (label: string) => act(async () => {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === label)!
  button.click()
})
const dates = () => [...host.querySelectorAll<HTMLInputElement>('input[type="date"]')].map((i) => i.value)

describe('B1: quick periods are calendar months of the browser', () => {
  for (const tz of ['Europe/Paris', 'UTC', 'America/New_York']) {
    it(`covers the 1st to the last day in ${tz}`, async () => {
      process.env.TZ = tz
      vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00.000Z'), toFake: ['Date'] })
      await mount()
      expect(dates()).toEqual(['2026-12-01', '2026-12-31'])
      await click('billing.filters.lastMonth')
      expect(dates()).toEqual(['2026-11-01', '2026-11-30'])
      await click('billing.filters.thisQuarter')
      expect(dates()).toEqual(['2026-10-01', '2026-12-31'])
      await click('billing.filters.lastQuarter')
      expect(dates()).toEqual(['2026-07-01', '2026-09-30'])
    })
  }

  it('sends the browser time zone with the period', async () => {
    process.env.TZ = 'Europe/Paris'
    response = { groups: [], grandTotalMinutes: 0, grandTotalBilledAmount: 0, ticketsWithoutTime: 0 }
    await mount()
    await click('billing.filters.load')
    expect(new URL(billingUrls[0], 'http://x').searchParams.get('tz')).toBe('Europe/Paris')
    expect(host.textContent).toContain('billing.empty')
  })
})

const row = (id: number, totalMinutes: number, extra: Record<string, unknown> = {}) => ({
  id, ticketNumber: `TK-${id}`, subject: `s${id}`, status: 'open', totalMinutes,
  entries: totalMinutes ? [{ duration: totalMinutes, description: '', date: '2026-12-02', hourly: !extra.isFlat }] : [],
  billedAmount: null, isFlat: false, hourlyMinutes: extra.isFlat ? 0 : totalMinutes, hasNoTimeEntries: totalMinutes === 0,
  aiSummary: null, aiSummaryGeneratedAt: null, aiSummaryStatus: null, ...extra,
})

function report(tickets: Array<ReturnType<typeof row>>) {
  const totalMinutes = tickets.reduce((s, t) => s + t.totalMinutes, 0)
  const flat = tickets.reduce((s, t) => s + ((t.billedAmount as number | null) ?? 0), 0)
  return {
    groups: [{ project: { id: 1, name: 'P' }, client: null, tickets, totalMinutes, totalBilledAmount: flat }],
    grandTotalMinutes: totalMinutes,
    grandTotalBilledAmount: flat,
    ticketsWithoutTime: tickets.filter((t) => t.hasNoTimeEntries).length,
  }
}

async function load(tickets: Array<ReturnType<typeof row>>) {
  response = report(tickets)
  await mount()
  await click('billing.filters.load')
  await click('billing.totals.copyRecap')
}

const projectTotal = () => /billing\.recap\.projectTotal : .*= (.*)billing/.exec(copied)![1]
const grandTotal = () => /billing\.recap\.grandTotal : .*= (.*)billing/.exec(copied)![1]
/** The grand total line shown on screen. */
const shownTotal = () => /billing\.totalLabel : [^=]*= ([\d.]+ EUR)/.exec(host.textContent!)![1]

describe('B4: totals are the sum of the tickets', () => {
  it('adds hourly time to flat rates (default rate 60 EUR/h)', async () => {
    // 120 min x 60/h = 120; flat 500; flat already counted elsewhere = 0. Total 620.
    await load([
      row(1, 120),
      row(2, 30, { isFlat: true, billedAmount: 500 }),
      row(3, 45, { isFlat: true, billedAmount: null }),
    ])
    expect(projectTotal()).toBe('620.00')
    expect(grandTotal()).toBe('620.00')
    expect(shownTotal()).toBe('620.00 EUR')
    // The project header: its own total, of which the fixed amounts.
    expect(host.textContent).toContain('3h 15min620.00 EUR500.00 EUR billing.groupAmountBilled')
    expect(copied).toContain('billing.recap.flatElsewhere')
  })

  it('adds the recorded amount of an hourly ticket to its later hours', async () => {
    // Quarter view: 300 recorded + 135 min x 60/h = 135. Second ticket: covered elsewhere, 0.
    await load([
      row(1, 225, { billedAmount: 300, hourlyMinutes: 135 }),
      row(2, 45, { hourlyMinutes: 0 }),
    ])
    expect(copied).toContain('= 435.00billing.recap.eurbilling.recap.recordedPlusHours')
    expect(copied).toContain('= 0.00billing.recap.eurbilling.recap.flatElsewhere')
    expect(grandTotal()).toBe('435.00')
    expect(shownTotal()).toBe('435.00 EUR')
  })

  it('rounds each ticket to the cent before adding', async () => {
    // 20 min x 50/h = 16.666... -> 16.67 each, three of them = 50.01.
    response = report([row(1, 20), row(2, 20), row(3, 20)])
    await mount()
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>('input[type="number"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '50')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('billing.filters.load')
    await click('billing.totals.copyRecap')
    expect(projectTotal()).toBe('50.01')
    expect(grandTotal()).toBe('50.01')
    expect(shownTotal()).toBe('50.01 EUR')
  })

  it('keeps a flat rate without time when empty tickets are hidden', async () => {
    response = report([row(1, 60), row(2, 0, { isFlat: true, billedAmount: 250 }), row(3, 0)])
    await mount()
    await click('billing.filters.load')
    await act(async () => { host.querySelector<HTMLInputElement>('label input[type="checkbox"]')!.click() })
    expect(host.textContent).toContain('TK-2')
    expect(host.textContent).not.toContain('TK-3')
    expect(shownTotal()).toBe('310.00 EUR') // 60 + 250
  })
})
