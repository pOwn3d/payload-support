import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { COLLABORATORS, FEEDBACK, fixtures, slugs, type Doc } from './mergeFixtures'

/**
 * Merges with every optional feature on, as the endpoints run them: with the
 * agent on `req`, so collection hooks see a staff write. Default SQLite setup.
 */
let payload: Payload
let f: ReturnType<typeof fixtures>
let agent: Doc

beforeAll(async () => {
  payload = await buildTestPayload({ features: { mcp: true, chat: true, pendingEmails: true } })
  f = fixtures(payload)
  agent = await f.staff()
}, 120_000)

afterEach(() => vi.restoreAllMocks())

/** One ticket carrying a row of every kind that a merge moves. */
async function scene() {
  const owner = await f.client()
  const guest = await f.client()
  const source = await f.ticket(owner)
  const target = await f.ticket(owner)
  const rows: Array<[string, Doc]> = []
  const add = async (collection: string, row: Promise<Doc>) => rows.push([collection, await row])

  await add(slugs.ticketMessages, f.message(source, {
    authorType: 'client', authorClient: owner.id, bodyHtml: '<p>hello</p>', isSolution: true,
  }))
  await add(slugs.ticketMessages, f.message(source, { isInternal: true }))
  await add(slugs.timeEntries, f.create(slugs.timeEntries, {
    ticket: source.id, duration: 15, description: 'call', date: new Date().toISOString(),
  }))
  await add(FEEDBACK, f.feedback(source, owner, 2))
  await add(slugs.satisfactionSurveys, f.create(slugs.satisfactionSurveys, {
    ticket: source.id, client: owner.id, rating: 5, comment: 'ok',
  }))
  await add(slugs.ticketActivityLog, f.create(slugs.ticketActivityLog, { ticket: source.id, action: 'status_changed' }))
  await add(slugs.notificationQueue, f.create(slugs.notificationQueue, {
    client: owner.id, ticket: source.id, type: 'ticket', title: 'x', message: 'y',
  }))
  await add(slugs.chatMessages, f.create(slugs.chatMessages, {
    session: `s-${source.id}`, client: owner.id, senderType: 'client', message: 'x', status: 'active', ticket: source.id,
  }))
  await add(slugs.pendingEmails, f.create(slugs.pendingEmails, {
    senderEmail: owner.email, subject: 'x', body: 'y', client: owner.id, processedTicket: source.id,
  }))
  await add(slugs.replyDrafts, f.create(slugs.replyDrafts, { ticket: source.id, body: 'draft', author: agent.id }))
  await add(COLLABORATORS, f.collaborator(source, guest, agent, 'collaborator'))
  return { owner, source, target, rows }
}

/** The rows as stored, without the links a merge is meant to change. */
async function contents(rows: Array<[string, Doc]>) {
  const out = []
  for (const [collection, row] of rows) {
    const doc = (await payload.findByID({
      collection: collection as never, id: row.id, depth: 0, overrideAccess: true,
    })) as any
    const { ticket, processedTicket, client, authorClient, email, updatedAt, ...kept } = doc
    out.push(kept)
  }
  return out
}

const linkOf = async (collection: string, id: Doc['id']) => {
  const doc = (await payload.findByID({ collection: collection as never, id, depth: 0, overrideAccess: true })) as any
  return doc.ticket ?? doc.processedTicket
}

describe('merging with every feature on', () => {
  it('moves each kind of row, reply drafts included, without altering any', async () => {
    const { source, target, rows } = await scene()
    const before = await contents(rows)

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(0)
    for (const [collection, row] of rows) {
      expect([collection, await linkOf(collection, row.id)]).toEqual([collection, target.id])
    }
    expect(await contents(rows)).toEqual(before)
  }, 60_000)

  it('merges the clients without altering any row', async () => {
    const { owner, rows } = await scene()
    const other = await f.client()
    const before = await contents(rows)

    const { status } = await f.call('clients', agent, { sourceId: owner.id, targetId: other.id })

    expect(status).toBe(200)
    expect(await contents(rows)).toEqual(before)
  }, 60_000)

  it('still does not let an agent move a draft to another ticket', async () => {
    const { source, target, rows } = await scene()
    const [, draft] = rows.find(([collection]) => collection === slugs.replyDrafts)!

    await payload.update({
      collection: slugs.replyDrafts as never,
      id: draft.id,
      data: { ticket: target.id } as never,
      user: { ...agent, collection: slugs.users } as never,
      overrideAccess: false,
    })

    expect(await linkOf(slugs.replyDrafts, draft.id)).toBe(source.id)
  }, 60_000)
})

describe('without transactions, a merge that fails on the way keeps the conversation', () => {
  it.each([
    ['reply draft', () => slugs.replyDrafts],
    ['history', () => slugs.ticketActivityLog],
    ['collaborator', () => COLLABORATORS],
  ])('leaves every message on the source when the %s cannot move', async (_label, collection) => {
    const { source, target } = await scene()
    const messages = await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })
    const updateOne = payload.db.updateOne.bind(payload.db)
    vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args: any) => {
      if (args.collection === collection()) throw new Error('injected failure')
      return updateOne(args)
    })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(500)
    expect(await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })).toEqual(messages)
  }, 60_000)
})

describe('a source ticket holding a value no longer accepted', () => {
  it('still merges, with every kind of row and the right total', async () => {
    const { source, target, rows } = await scene()
    await f.create(slugs.timeEntries, { ticket: target.id, duration: 5, date: new Date().toISOString() })
    await payload.db.updateOne({ collection: slugs.tickets as never, id: source.id, data: { subject: '' } })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    const merged = (await payload.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0 })) as any
    expect(merged.totalTimeMinutes).toBe(20)
    for (const [collection, row] of rows) {
      const after = (await payload.findByID({ collection: collection as never, id: row.id, depth: 0 })) as any
      expect(after.ticket ?? after.processedTicket, collection).toBe(target.id)
    }
  }, 60_000)
})
