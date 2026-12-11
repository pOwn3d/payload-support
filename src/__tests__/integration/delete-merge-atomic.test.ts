import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { killTransaction, type Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { COLLABORATORS, FEEDBACK, SUMMARIES, fixtures, slugs, type Doc } from './mergeFixtures'

/**
 * With SQLite `transactionOptions`, a delete or a merge that fails halfway
 * changes nothing.
 */
let payload: Payload
let f: ReturnType<typeof fixtures>
let agent: Doc

beforeAll(async () => {
  payload = await buildTestPayload(
    { features: { chat: true, pendingEmails: true, mcp: true } },
    { transactional: true },
  )
  f = fixtures(payload)
  agent = await f.staff()
}, 120_000)

afterEach(() => vi.restoreAllMocks())

const TABLES = () => [
  slugs.supportClients, slugs.tickets, slugs.ticketMessages, slugs.ticketActivityLog,
  slugs.timeEntries, slugs.satisfactionSurveys, slugs.notificationQueue, slugs.chatMessages,
  slugs.pendingEmails, slugs.replyDrafts, FEEDBACK, COLLABORATORS, SUMMARIES,
]

/** Every row and its links, so that "unchanged" means unchanged. */
async function snapshot() {
  const state: Record<string, unknown[]> = {}
  for (const collection of TABLES()) {
    const { docs } = await payload.find({
      collection: collection as never, pagination: false, depth: 0, sort: 'id', overrideAccess: true,
    })
    state[collection] = docs.map((d: any) => ({
      id: d.id,
      ticket: d.ticket,
      client: d.client,
      authorClient: d.authorClient,
      invitedBy: d.invitedBy,
      email: d.email,
      relatedTickets: d.relatedTickets,
      mergedInto: d.mergedInto,
      totalTimeMinutes: d.totalTimeMinutes,
    }))
  }
  return state
}

/** Makes one adapter write on `collection` fail, and tells whether it was reached. */
function failOn(method: 'deleteOne' | 'updateOne' | 'create', collection: string) {
  const original = (payload.db as any)[method].bind(payload.db)
  const hit = { reached: false }
  vi.spyOn(payload.db as any, method).mockImplementation(async (args: any) => {
    if (args.collection === collection) {
      hit.reached = true
      throw new Error('injected failure')
    }
    return original(args)
  })
  return hit
}

/** A client with two tickets, every kind of child row on the first one. */
async function scene() {
  const owner = await f.client()
  const guest = await f.client()
  const source = await f.ticket(owner)
  const target = await f.ticket(owner)
  await f.ticket(guest, { relatedTickets: [source.id] })
  await f.message(source, { authorType: 'client', authorClient: owner.id })
  await f.create(slugs.timeEntries, { ticket: source.id, duration: 15, date: new Date().toISOString() })
  await f.create(slugs.ticketActivityLog, { ticket: source.id, action: 'status_changed' })
  await f.create(slugs.satisfactionSurveys, { ticket: source.id, client: owner.id, rating: 5 })
  await f.create(slugs.notificationQueue, { client: owner.id, ticket: source.id, type: 'ticket', title: 'x', message: 'y' })
  await f.create(slugs.chatMessages, {
    session: `s-${source.id}`, client: owner.id, senderType: 'client', message: 'x', status: 'active', ticket: source.id,
  })
  await f.create(slugs.pendingEmails, {
    senderEmail: owner.email, subject: 'x', body: 'y', client: owner.id, processedTicket: source.id,
  })
  await f.create(slugs.replyDrafts, { ticket: source.id, body: 'draft' })
  await f.feedback(source, owner)
  await f.collaborator(source, guest, owner, 'viewer', true)
  await f.create(SUMMARIES, { client: owner.id, clientName: 'O', summary: 'derived' })
  return { owner, guest, source, target }
}

const removeTicket = (id: Doc['id']) =>
  payload.delete({ collection: slugs.tickets as never, id, overrideAccess: true })

describe('with transactions, a failure halfway changes nothing', () => {
  it.each([
    ['the ticket itself', 'deleteOne' as const, (): string => slugs.tickets],
    ['a rating', 'deleteOne' as const, (): string => FEEDBACK],
    ['the last child', 'deleteOne' as const, (): string => slugs.ticketMessages],
  ])('deleting a ticket, failing on %s', async (_label, method, collection) => {
    const { source } = await scene()
    const before = await snapshot()
    const hit = failOn(method, collection())

    await expect(removeTicket(source.id)).rejects.toThrow()

    expect(hit.reached).toBe(true)
    expect(await snapshot()).toEqual(before)
  }, 60_000)

  it.each([
    ['the source delete', 'deleteOne' as const, (): string => slugs.tickets],
    ['a rating move', 'updateOne' as const, (): string => FEEDBACK],
    ['the merge note', 'create' as const, (): string => slugs.ticketMessages],
    ['a message move', 'updateOne' as const, (): string => slugs.ticketMessages],
    ['a draft move', 'updateOne' as const, (): string => slugs.replyDrafts],
  ])('merging tickets, failing on %s', async (_label, method, collection) => {
    const { source, target } = await scene()
    const before = await snapshot()
    const hit = failOn(method, collection())

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(500)
    expect(hit.reached).toBe(true)
    expect(await snapshot()).toEqual(before)
  }, 60_000)

  it.each([
    ['the client delete', 'deleteOne' as const, (): string => slugs.supportClients],
    ['a collaborator move', 'updateOne' as const, (): string => COLLABORATORS],
  ])('merging clients, failing on %s', async (_label, method, collection) => {
    const { owner } = await scene()
    const target = await f.client()
    const before = await snapshot()
    const hit = failOn(method, collection())

    const { status } = await f.call('clients', agent, { sourceId: owner.id, targetId: target.id })

    expect(status).toBe(500)
    expect(hit.reached).toBe(true)
    expect(await snapshot()).toEqual(before)
  }, 60_000)
})

describe('a transaction rolled back under our feet stops the operation', () => {
  // What a hook that swallows a failed nested operation leaves behind: no
  // transaction, so every later write would be committed for good.
  function loseTransactionOn(method: 'deleteOne' | 'updateOne', collection: string) {
    const original = (payload.db as any)[method].bind(payload.db)
    vi.spyOn(payload.db as any, method).mockImplementation(async (args: any) => {
      if (args.collection !== collection) return original(args)
      await killTransaction(args.req)
      return null
    })
  }

  it('while deleting a ticket', async () => {
    const { source } = await scene()
    const messages = await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })
    loseTransactionOn('deleteOne', FEEDBACK)

    await expect(removeTicket(source.id)).rejects.toThrow()

    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(1)
    expect(await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })).toEqual(messages)
  }, 60_000)

  it('while merging tickets', async () => {
    const { source, target } = await scene()
    loseTransactionOn('updateOne', slugs.timeEntries)

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(500)
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(1)
    expect(await f.count(FEEDBACK, { ticket: { equals: source.id } })).toBe(1)
  }, 60_000)
})

describe('with transactions, the three operations still succeed', () => {
  it('merges tickets, merges clients and deletes a ticket', async () => {
    const { owner, source, target } = await scene()
    const other = await f.client()

    const merged = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })
    expect(merged.status).toBe(200)
    expect(await f.count(slugs.chatMessages, { ticket: { equals: target.id } })).toBe(1)
    expect(await f.count(slugs.replyDrafts, { ticket: { equals: target.id } })).toBe(1)
    expect(await f.count(slugs.pendingEmails, { processedTicket: { equals: target.id } })).toBe(1)

    const clients = await f.call('clients', agent, { sourceId: owner.id, targetId: other.id })
    expect(clients.status).toBe(200)
    expect(clients.body.merged.chatMessages).toBe(1)
    expect(clients.body.merged.pendingEmails).toBe(1)
    expect(await f.count(slugs.supportClients, { id: { equals: owner.id } })).toBe(0)

    await removeTicket(target.id)
    expect(await f.count(slugs.tickets, { id: { equals: target.id } })).toBe(0)
    expect(await f.count(slugs.ticketMessages, { ticket: { equals: target.id } })).toBe(0)
  }, 60_000)
})

describe('a source ticket holding a value no longer accepted', () => {
  it('still merges in a transaction', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const now = new Date().toISOString()
    await f.create(slugs.timeEntries, { ticket: source.id, duration: 40, date: now })
    await f.create(slugs.timeEntries, { ticket: target.id, duration: 5, date: now })
    await payload.db.updateOne({ collection: slugs.tickets as never, id: source.id, data: { subject: '' } })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    const merged = (await payload.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0 })) as any
    expect(merged.totalTimeMinutes).toBe(45)
  }, 60_000)
})
