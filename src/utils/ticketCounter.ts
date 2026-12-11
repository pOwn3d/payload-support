import type { Payload, PayloadRequest } from 'payload'
import type { CollectionSlugs } from './slugs'
import { dbCreate, dbFind } from './db'

/** Creates the numbering counter, from the highest existing number, if it is missing. */
export async function ensureTicketCounter(payload: Payload, slugs: CollectionSlugs, req?: PayloadRequest): Promise<void> {
  const counters = await dbFind(payload, slugs.counters, {
    where: { key: { equals: slugs.tickets } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
    req,
  })
  if (counters.docs.length > 0) return

  const tickets = await dbFind<{ ticketNumber?: string }>(payload, slugs.tickets, {
    limit: 0,
    depth: 0,
    overrideAccess: true,
    select: { ticketNumber: true },
    req,
  })
  const highest = tickets.docs.reduce((max, ticket) => {
    const match = String(ticket.ticketNumber || '').match(/(\d+)$/)
    return match ? Math.max(max, Number(match[1])) : max
  }, 0)
  await dbCreate(payload, slugs.counters, {
    data: { key: slugs.tickets, nextValue: highest + 1 },
    overrideAccess: true,
    req,
  })
}

/**
 * Takes the next number with a single atomic increment, so two transactions
 * cannot read the same value: on Postgres the second one waits for the first to
 * commit. Returns null when the counter does not exist yet.
 */
export async function takeTicketNumber(req: PayloadRequest, slugs: CollectionSlugs): Promise<number | null> {
  const counter = await req.payload.db.updateOne({
    collection: slugs.counters as never,
    where: { key: { equals: slugs.tickets } },
    data: { nextValue: { $inc: 1 } },
    req,
  })
  return counter ? Number((counter as unknown as { nextValue: number }).nextValue) - 1 : null
}
