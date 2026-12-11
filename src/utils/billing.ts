/**
 * What a period owes, shared by `/support/billing` and `/support/billing/invoice`
 * so the pre-billing view and the invoice cannot disagree.
 *
 * - Time: the billable time entries dated within the period, whole calendar days
 *   of the requested time zone.
 * - A fixed amount (a flat price, or the `billedAmount` of an hourly ticket) is
 *   counted once: in the period of the ticket's first billable time entry, or of
 *   its creation when it has none.
 * - A flat ticket is never charged by the hour. On an hourly ticket, a
 *   `billedAmount` covers the calendar month of that first entry; later months are
 *   charged at the hourly rate.
 */
import type { Payload, PayloadRequest, Where } from 'payload'
import type { CollectionSlugs } from './slugs'
import { dbFind } from './db'
import { agentTicketWhere, withScope } from './teamAccess'

const PAGE_SIZE = 500
const MAX_PAGES = 50

export interface BillingPeriod {
  /** First instant of `from`, ISO. */
  start: string
  /** First instant after `to`, ISO. */
  end: string
  /** IANA zone the days and months are read in. */
  timeZone: string
}

export interface BillingEntry {
  duration: number
  description: string
  date: string
  /** Charged at the hourly rate: neither a flat ticket nor covered by a `billedAmount`. */
  hourly: boolean
}

interface TicketDoc {
  id: number | string
  createdAt: string
  billingType?: string | null
  billedAmount?: number | null
  flatRateAmount?: number | null
  volunteer?: boolean | null
  [field: string]: unknown
}

interface EntryDoc {
  ticket?: number | string | { id: number | string } | null
  date: string
  duration?: number | null
  description?: string | null
  billable?: boolean | null
}

export interface BillingRow {
  ticket: TicketDoc
  entries: BillingEntry[]
  minutes: number
  /** Minutes of the period charged at the hourly rate. */
  hourlyMinutes: number
  /** `billingType: 'flat'`: its time is never charged by the hour. */
  isFlat: boolean
  /** Fixed amount counted in this period, null when there is none or it belongs to another one. */
  flatAmount: number | null
  /** No time entry at all in the period, billable or not. */
  hasNoTimeEntries: boolean
}

function midnight(day: number, timeZone: string): number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  })
  const offset = (instant: number) => {
    const p = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, Number(part.value)]))
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - instant
  }
  // Two passes: the offset at UTC midnight can differ from the one at local midnight (DST).
  return day - offset(day - offset(day))
}

function calendarDay(value: string): number | null {
  const day = Date.parse(`${value}T00:00:00.000Z`)
  // The round trip refuses anything but an existing YYYY-MM-DD (2024-02-30 would roll over).
  return Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== value ? null : day
}

/**
 * Bounds of the `from`..`to` calendar days, both included. `timeZone` is an IANA
 * name; without it the server's own zone applies (the `TZ` variable).
 * Returns null on a malformed date or an unknown zone.
 */
export function parsePeriod(from: string, to: string, timeZone?: string | null): BillingPeriod | null {
  const first = calendarDay(from)
  const last = calendarDay(to)
  if (first === null || last === null) return null
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  try {
    return {
      start: new Date(midnight(first, zone)).toISOString(),
      end: new Date(midnight(last + 86_400_000, zone)).toISOString(),
      timeZone: zone,
    }
  } catch {
    return null // RangeError: unknown time zone
  }
}

/** First instant of the month following the one `instant` falls in. */
function nextMonth(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric' }).formatToParts(instant)
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  // `month` is 1-based, so `Date.UTC` reads it as the following month.
  return midnight(Date.UTC(part('year'), part('month'), 1), timeZone)
}

export const roundCents = (amount: number): number => Math.round(amount * 100) / 100

async function findAll<T>(payload: Payload, slug: string, options: Record<string, unknown>): Promise<T[]> {
  const docs: T[] = []
  let page = 1
  let hasMore = true
  while (hasMore && page <= MAX_PAGES) {
    const batch = await dbFind<T>(payload, slug, { ...options, limit: PAGE_SIZE, page, overrideAccess: true })
    docs.push(...batch.docs)
    hasMore = batch.hasNextPage ?? false
    page++
  }
  return docs
}

function chunks<T>(values: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += PAGE_SIZE) out.push(values.slice(i, i + PAGE_SIZE))
  return out
}

const ticketIdOf = (entry: EntryDoc) => (typeof entry.ticket === 'object' ? entry.ticket?.id : entry.ticket)
const isBillable = (entry: EntryDoc) => entry.billable !== false

/**
 * Billable tickets with something to show for the period. With `includeIdle`, the
 * tickets created, updated or resolved in the period without any time entry are
 * kept too, so that forgotten time can be spotted.
 */
export async function collectBilling(
  req: PayloadRequest,
  slugs: CollectionSlugs,
  options: {
    period: BillingPeriod
    projectId?: string | null
    includeIdle?: boolean
    select: Record<string, true>
  },
): Promise<BillingRow[]> {
  const { payload } = req
  const { start, end, timeZone } = options.period

  const periodEntries = await findAll<EntryDoc>(payload, slugs.timeEntries, {
    where: { and: [{ date: { greater_than_equal: start } }, { date: { less_than: end } }] },
    sort: 'date',
    depth: 0,
  })

  const withAnyEntry = new Set<string>()
  const billableEntries = new Map<string, BillingEntry[]>()
  const workedIds: Array<number | string> = []
  for (const entry of periodEntries) {
    const id = ticketIdOf(entry)
    if (id === undefined || id === null) continue
    const key = String(id)
    withAnyEntry.add(key)
    if (!isBillable(entry)) continue
    if (!billableEntries.has(key)) {
      billableEntries.set(key, [])
      workedIds.push(id)
    }
    billableEntries.get(key)!.push({ duration: entry.duration || 0, description: entry.description || '', date: entry.date || '', hourly: true })
  }

  const base: Where[] = [
    { billable: { equals: true } },
    ...(options.projectId ? [{ project: { equals: Number(options.projectId) } } as Where] : []),
  ]
  const within = (field: string): Where => ({ and: [{ [field]: { greater_than_equal: start } }, { [field]: { less_than: end } }] })
  const selections: Where[] = [
    // Tickets without an entry: a flat price may belong to their creation period.
    { or: (options.includeIdle ? ['createdAt', 'updatedAt', 'resolvedAt'] : ['createdAt']).map(within) },
    ...chunks(workedIds).map((ids): Where => ({ id: { in: ids } })),
  ]

  const scope = await agentTicketWhere(req, slugs)
  const tickets = new Map<string, TicketDoc>()
  for (const selection of selections) {
    const docs = await findAll<TicketDoc>(payload, slugs.tickets, {
      where: withScope({ and: [...base, selection] }, scope),
      // depth 2: callers read ticket.project.client.company.
      depth: 2,
      select: { ...options.select, billingType: true, flatRateAmount: true, billedAmount: true, volunteer: true, createdAt: true },
    })
    for (const doc of docs) {
      if (doc.volunteer !== true) tickets.set(String(doc.id), doc)
    }
  }

  const isFlat = (t: TicketDoc) => t.billingType === 'flat'
  const hasFixedAmount = (t: TicketDoc) => isFlat(t) || Boolean(t.billedAmount)

  // Where else these tickets were worked on, to count their amount only once.
  const firstWorkBefore = new Map<string, number>()
  const workedElsewhere = new Set<string>()
  const fixedIds = [...tickets.values()].filter(hasFixedAmount).map((t) => t.id)
  for (const ids of chunks(fixedIds)) {
    const others = await findAll<EntryDoc>(payload, slugs.timeEntries, {
      where: { and: [{ ticket: { in: ids } }, { or: [{ date: { less_than: start } }, { date: { greater_than_equal: end } }] }] },
      depth: 0,
      select: { ticket: true, date: true, billable: true },
    })
    for (const entry of others.filter(isBillable)) {
      const key = String(ticketIdOf(entry))
      workedElsewhere.add(key)
      const date = Date.parse(entry.date)
      if (date < Date.parse(start)) firstWorkBefore.set(key, Math.min(date, firstWorkBefore.get(key) ?? date))
    }
  }

  const rows: BillingRow[] = []
  // Newest ticket first, as the collection sorts by default.
  const ordered = [...tickets.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  for (const ticket of ordered) {
    const key = String(ticket.id)
    const workedEntries = billableEntries.get(key) || []
    const minutes = workedEntries.reduce((sum, e) => sum + e.duration, 0)
    const before = firstWorkBefore.get(key)

    let flatAmount: number | null = null
    if (hasFixedAmount(ticket) && before === undefined) {
      const created = Date.parse(ticket.createdAt)
      const countedHere = workedEntries.length > 0
        || (!workedElsewhere.has(key) && created >= Date.parse(start) && created < Date.parse(end))
      // `??`: a `billedAmount` of 0 typed on a flat ticket wins over its flat rate.
      if (countedHere) flatAmount = ticket.billedAmount ?? ticket.flatRateAmount ?? 0
    }

    // On an hourly ticket, the recorded amount stands for the month of the first work.
    const firstWork = before ?? (workedEntries.length ? Date.parse(workedEntries[0].date) : undefined)
    const coveredUntil = ticket.billedAmount && firstWork !== undefined ? nextMonth(firstWork, timeZone) : -Infinity
    const entries = workedEntries.map((e) => ({ ...e, hourly: !isFlat(ticket) && Date.parse(e.date) >= coveredUntil }))
    const hourlyMinutes = entries.reduce((sum, e) => sum + (e.hourly ? e.duration : 0), 0)

    const hasNoTimeEntries = !withAnyEntry.has(key)
    if (minutes > 0 || flatAmount || (options.includeIdle && hasNoTimeEntries)) {
      rows.push({ ticket, entries, minutes, hourlyMinutes, isFlat: isFlat(ticket), flatAmount, hasNoTimeEntries })
    }
  }
  return rows
}
