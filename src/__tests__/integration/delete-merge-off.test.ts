import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { COLLABORATORS, FEEDBACK, fixtures, slugs, type Doc } from './mergeFixtures'

/**
 * Merges and deletion with every optional feature off, and on records that have
 * lost something they require since they were written. `sla` stays on: with it
 * off the config does not build (Tickets points at `sla-policies` regardless).
 */
let payload: Payload
let f: ReturnType<typeof fixtures>
let agent: Doc

beforeAll(async () => {
  payload = await buildTestPayload({
    features: {
      ai: false, authLogs: false, chat: false, customStatuses: false, emailTracking: false, macros: false,
      mcp: false, pendingEmails: false, timeTracking: false, webhooks: false,
    },
  })
  f = fixtures(payload)
  agent = await f.staff()
}, 120_000)

afterEach(() => vi.restoreAllMocks())

const read = async (collection: string, id: Doc['id']) =>
  (await payload.findByID({ collection: collection as never, id, depth: 0, overrideAccess: true })) as any

/** A ticket whose time total was recorded while time tracking was still on. */
const timed = (owner: Doc, totalTimeMinutes: number) => f.ticket(owner, { totalTimeMinutes })

describe('with every optional feature off', () => {
  it('adds the source time to the target instead of resetting it', async () => {
    const owner = await f.client()
    const source = await timed(owner, 30)
    const target = await timed(owner, 90)

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    expect((await read(slugs.tickets, target.id)).totalTimeMinutes).toBe(120)
  }, 60_000)

  it('does not count the source time twice when a failed merge is run again', async () => {
    const owner = await f.client()
    const source = await timed(owner, 30)
    const target = await timed(owner, 90)
    const body = { sourceTicketId: source.id, targetTicketId: target.id }
    const deleteOne = payload.db.deleteOne.bind(payload.db)
    vi.spyOn(payload.db, 'deleteOne').mockImplementation(async (args: any) => {
      if (args.collection === slugs.tickets) throw new Error('injected failure')
      return deleteOne(args)
    })
    expect((await f.call('tickets', agent, body)).status).toBe(500)
    vi.restoreAllMocks()

    expect((await f.call('tickets', agent, body)).status).toBe(200)
    expect((await read(slugs.tickets, target.id)).totalTimeMinutes).toBe(120)
  }, 60_000)

  it('merges tickets, merges clients and deletes a ticket', async () => {
    const owner = await f.client()
    const guest = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const message = await f.message(source)
    await f.feedback(source, owner)
    await f.collaborator(source, guest, agent)

    expect((await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })).status).toBe(200)
    expect((await read(slugs.ticketMessages, message.id)).ticket).toBe(target.id)

    const other = await f.client()
    expect((await f.call('clients', agent, { sourceId: owner.id, targetId: other.id })).status).toBe(200)
    expect((await read(slugs.tickets, target.id)).client).toBe(other.id)

    await payload.delete({ collection: slugs.tickets as never, id: target.id, overrideAccess: true })
    expect(await f.count(slugs.ticketMessages, { ticket: { equals: target.id } })).toBe(0)
    expect(await f.count(FEEDBACK, { ticket: { equals: target.id } })).toBe(0)
  }, 60_000)
})

describe('records that lost something they require', () => {
  /** A guest invited by an agent whose account has since been removed. */
  async function orphanedInvitation() {
    const owner = await f.client()
    const guest = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const former = await f.staff()
    const row = await f.collaborator(source, guest, former, 'collaborator')
    await payload.delete({ collection: slugs.users as never, id: former.id, overrideAccess: true })
    return { guest, source, target, row }
  }

  it('merges a ticket shared by an agent who is gone', async () => {
    const { source, target, row } = await orphanedInvitation()

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    expect(await read(COLLABORATORS, row.id)).toMatchObject({ ticket: target.id, role: 'collaborator' })
  }, 60_000)

  it('merges a client invited by an agent who is gone', async () => {
    const { guest, row } = await orphanedInvitation()
    const other = await f.client()

    const { status } = await f.call('clients', agent, { sourceId: guest.id, targetId: other.id })

    expect(status).toBe(200)
    expect(await read(COLLABORATORS, row.id)).toMatchObject({ client: other.id, email: other.email })
  }, 60_000)
})
