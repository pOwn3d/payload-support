import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { handleEndpoints, type Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { COLLABORATORS, FEEDBACK, PW, SUMMARIES, fixtures, slugs, type Doc } from './mergeFixtures'

/**
 * Deleting a ticket and merging tickets or clients must take or move every row
 * that points at them. Runs on the default SQLite setup (no transactions); the
 * rollback guarantees are in delete-merge-atomic.test.ts.
 */
let payload: Payload
let f: ReturnType<typeof fixtures>
let agent: Doc

beforeAll(async () => {
  payload = await buildTestPayload()
  f = fixtures(payload)
  agent = await f.staff()
}, 120_000)

afterEach(() => vi.restoreAllMocks())

describe('deleting a ticket', () => {
  it('answers 200 for a rated, shared ticket and leaves nothing behind', async () => {
    const owner = await f.client()
    const guest = await f.client()
    const ticket = await f.ticket(owner)
    await f.message(ticket)
    await f.feedback(ticket, owner)
    await f.collaborator(ticket, guest, agent)

    const { token } = await payload.login({ collection: 'users', data: { email: agent.email, password: PW } })
    const response = await handleEndpoints({
      config: payload.config,
      request: new Request(`http://localhost:3000/api/${slugs.tickets}/${ticket.id}`, {
        method: 'DELETE',
        headers: { Authorization: `JWT ${token}` },
      }),
    })

    expect(response.status).toBe(200)
    for (const collection of [slugs.ticketMessages, slugs.ticketActivityLog, FEEDBACK, COLLABORATORS]) {
      expect(await f.count(collection, { ticket: { equals: ticket.id } })).toBe(0)
    }
    expect(await f.count(slugs.tickets, { id: { equals: ticket.id } })).toBe(0)
    expect(await f.count(slugs.supportClients, { id: { in: [owner.id, guest.id] } })).toBe(2)
  }, 60_000)

  it('does not rewrite the ticket it is deleting to roll up its time', async () => {
    const ticket = await f.ticket(await f.client())
    await f.create(slugs.timeEntries, { ticket: ticket.id, duration: 5, date: new Date().toISOString() })
    const updateOne = vi.spyOn(payload.db, 'updateOne')

    await payload.delete({ collection: slugs.tickets as never, id: ticket.id, overrideAccess: true })

    // Only the rollup matters: another writer may still touch the row to lock it.
    // One write of the total column alone, so that it stays true if the deletion
    // fails afterwards; a rollup through the collection would send the whole ticket.
    expect(
      updateOne.mock.calls.map(([args]) => (args as any).data ?? {}).filter((data) => 'totalTimeMinutes' in data),
    ).toEqual([{ totalTimeMinutes: 0 }])
    expect(await f.count(slugs.timeEntries, { ticket: { equals: ticket.id } })).toBe(0)
  }, 60_000)

  it('stops at the first child it cannot delete instead of dropping the rest', async () => {
    const owner = await f.client()
    const ticket = await f.ticket(owner)
    await f.message(ticket)
    await f.feedback(ticket, owner)

    const deleteOne = payload.db.deleteOne.bind(payload.db)
    vi.spyOn(payload.db, 'deleteOne').mockImplementation(async (args: any) => {
      if (args.collection === FEEDBACK) throw new Error('injected failure')
      return deleteOne(args)
    })

    await expect(
      payload.delete({ collection: slugs.tickets as never, id: ticket.id, overrideAccess: true }),
    ).rejects.toThrow()

    expect(await f.count(slugs.tickets, { id: { equals: ticket.id } })).toBe(1)
    expect(await f.count(slugs.ticketMessages, { ticket: { equals: ticket.id } })).toBe(1)
  }, 60_000)
})

describe('merging tickets', () => {
  it('moves all 520 messages and time entries past the old 500 page', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    // Straight to the adapter: 520 rows through the hooks would take minutes.
    const now = new Date().toISOString()
    for (let i = 0; i < 520; i++) {
      await payload.db.create({
        collection: slugs.ticketMessages as never,
        data: { ticket: source.id, body: `m${i}`, authorType: 'admin', createdAt: now, updatedAt: now },
      })
      await payload.db.create({
        collection: slugs.timeEntries as never,
        data: { ticket: source.id, duration: 1, date: now, createdAt: now, updatedAt: now },
      })
    }
    const before = await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })
    expect(before).toHaveLength(520)

    const { status, body } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    expect(body.messagesMoved).toBe(520)
    expect(body.timeEntriesMoved).toBe(520)
    expect(await f.count(slugs.ticketMessages, { ticket: { equals: source.id } })).toBe(0)
    expect(await f.count(slugs.ticketMessages, { id: { in: before }, ticket: { equals: target.id } })).toBe(520)
    expect(await f.count(slugs.timeEntries, { ticket: { equals: target.id } })).toBe(520)
    const merged = (await payload.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0 })) as any
    expect(merged.totalTimeMinutes).toBe(520)
  }, 300_000)

  it('carries the rating, survey, history, collaborators and links over to the target', async () => {
    const owner = await f.client()
    const [guest, both] = [await f.client(), await f.client()]
    const elsewhere = await f.ticket(owner)
    const source = await f.ticket(owner, { relatedTickets: [elsewhere.id] })
    const target = await f.ticket(owner)
    const bystander = await f.ticket(owner, { relatedTickets: [source.id], mergedInto: source.id })

    const rating = await f.feedback(source, owner, 2)
    const survey = await f.create(slugs.satisfactionSurveys, { ticket: source.id, client: owner.id, rating: 5 })
    const history = await f.create(slugs.ticketActivityLog, { ticket: source.id, action: 'status_changed' })
    const guestRow = await f.collaborator(source, guest, agent)
    await f.collaborator(source, both, agent)
    const kept = await f.collaborator(target, both, agent, 'collaborator')
    const notification = await f.create(slugs.notificationQueue, {
      client: owner.id, ticket: source.id, type: 'ticket', title: 'x', message: 'y',
    })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(0)
    const onTarget = { ticket: { equals: target.id } }
    expect(await f.ids(FEEDBACK, onTarget)).toEqual([rating.id])
    expect(await f.ids(slugs.satisfactionSurveys, onTarget)).toEqual([survey.id])
    expect(await f.ids(slugs.ticketActivityLog, onTarget)).toContain(history.id)
    expect(await f.ids(slugs.notificationQueue, onTarget)).toContain(notification.id)
    // The guest already on the target keeps that row only.
    expect(await f.ids(COLLABORATORS, onTarget)).toEqual([guestRow.id, kept.id].sort())
    expect(await f.count(COLLABORATORS, { client: { equals: both.id } })).toBe(1)

    const linked = (await payload.findByID({ collection: slugs.tickets as never, id: bystander.id, depth: 0 })) as any
    expect(linked.relatedTickets).toEqual([target.id])
    expect(linked.mergedInto).toBe(target.id)
    const merged = (await payload.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0 })) as any
    expect(merged.relatedTickets).toEqual([elsewhere.id])
    // The note is a trace, not a reply: it must not count as the first response.
    expect(merged.firstResponseAt ?? null).toBeNull()
  }, 60_000)

  it.each([
    ['rating', () => FEEDBACK],
    ['survey', () => slugs.satisfactionSurveys],
  ])('refuses with 409, changing nothing, when both tickets have a %s', async (_label, collection) => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    await f.message(source)
    await f.create(collection(), { ticket: source.id, client: owner.id, rating: 1 })
    await f.create(collection(), { ticket: target.id, client: owner.id, rating: 5 })

    const { status, body } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(409)
    expect(body.error).toBeTruthy()
    // Surveys have no admin screen: the answer has to say how to remove one.
    expect(body.error.includes('API')).toBe(_label === 'survey')
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(1)
    expect(await f.count(slugs.ticketMessages, { ticket: { equals: source.id } })).toBe(1)
    expect(await f.count(collection(), { ticket: { equals: source.id } })).toBe(1)
  }, 60_000)

  it('keeps the source ticket when a message did not actually move', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const stuck = await f.message(source)

    // A write that reports success and changes nothing.
    const updateOne = payload.db.updateOne.bind(payload.db)
    vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args: any) => {
      if (args.collection === slugs.ticketMessages) return stuck as any
      return updateOne(args)
    })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(500)
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(1)
    expect(await f.ids(slugs.ticketMessages, { ticket: { equals: source.id } })).toEqual([stuck.id])
  }, 60_000)
})

describe('time totals', () => {
  const total = async (ticket: Doc) =>
    ((await payload.findByID({ collection: slugs.tickets as never, id: ticket.id, depth: 0 })) as any)
      .totalTimeMinutes
  const log = (ticket: Doc, duration: number) =>
    f.create(slugs.timeEntries, { ticket: ticket.id, duration, date: new Date().toISOString() })
  const pair = async () => {
    const owner = await f.client()
    return [await f.ticket(owner), await f.ticket(owner)]
  }
  const merge = (source: Doc, target: Doc) =>
    f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

  it('follows a time entry moved to another ticket, on both sides', async () => {
    const [source, target] = await pair()
    const entry = await log(source, 40)

    await payload.update({
      collection: slugs.timeEntries as never, id: entry.id, data: { ticket: target.id } as never,
      overrideAccess: true,
    })

    expect([await total(source), await total(target)]).toEqual([0, 40])
  }, 60_000)

  it('lets an entry leave a ticket holding a value no longer accepted', async () => {
    const [source, target] = await pair()
    const entry = await log(source, 40)
    await log(target, 5)
    await payload.db.updateOne({ collection: slugs.tickets as never, id: source.id, data: { subject: '' } })

    await payload.update({
      collection: slugs.timeEntries as never, id: entry.id, data: { ticket: target.id } as never,
      overrideAccess: true,
    })

    expect([await total(source), await total(target)]).toEqual([0, 45])
  }, 60_000)

  it('counts once an entry that was moved to the target before the merge', async () => {
    const [source, target] = await pair()
    const entry = await log(source, 40)
    await payload.update({
      collection: slugs.timeEntries as never, id: entry.id, data: { ticket: target.id } as never,
      overrideAccess: true,
    })

    expect((await merge(source, target)).status).toBe(200)
    expect(await total(target)).toBe(40)
  }, 60_000)

  it('counts once an entry when the source total was already out of date', async () => {
    const [source, target] = await pair()
    await log(target, 40)
    // What an entry moved before this version left behind.
    await payload.db.updateOne({
      collection: slugs.tickets as never, id: source.id, data: { totalTimeMinutes: 40 },
    })

    expect((await merge(source, target)).status).toBe(200)
    expect(await total(target)).toBe(40)
  }, 60_000)

  it('corrects a target total that its entries no longer explain', async () => {
    const [source, target] = await pair()
    await log(target, 30)
    await payload.db.updateOne({
      collection: slugs.tickets as never, id: target.id, data: { totalTimeMinutes: 70 },
    })

    expect((await merge(source, target)).status).toBe(200)
    expect(await total(target)).toBe(30)
  }, 60_000)

  it('stays right when time is logged between a failed merge and its second run', async () => {
    const [source, target] = await pair()
    await log(source, 25)
    await f.message(source)
    const updateOne = payload.db.updateOne.bind(payload.db)
    vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args: any) => {
      if (args.collection === slugs.ticketMessages) throw new Error('injected failure')
      return updateOne(args)
    })
    expect((await merge(source, target)).status).toBe(500)
    vi.restoreAllMocks()
    // Right between the two runs, whether the move was rolled back or kept.
    for (const ticket of [source, target]) {
      const { docs } = await payload.find({
        collection: slugs.timeEntries as never, where: { ticket: { equals: ticket.id } }, depth: 0,
        overrideAccess: true,
      })
      expect(await total(ticket)).toBe(docs.reduce((sum, e: any) => sum + e.duration, 0))
    }
    await log(target, 20)

    expect((await merge(source, target)).status).toBe(200)
    expect(await total(target)).toBe(45)
  }, 60_000)
})

describe('tickets linked to the source', () => {
  it('are re-pointed even when an old value of theirs is no longer accepted', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const old = await f.ticket(owner, { relatedTickets: [source.id], mergedInto: source.id, tags: ['seo'] })
    await payload.db.updateOne({
      collection: slugs.tickets as never, id: old.id, data: { subject: '' },
    })

    const { status } = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(status).toBe(200)
    const after = (await payload.findByID({ collection: slugs.tickets as never, id: old.id, depth: 0 })) as any
    expect(after).toMatchObject({
      relatedTickets: [target.id], mergedInto: target.id, tags: ['seo'], subject: '',
    })
  }, 60_000)
})

describe('answers that did not change', () => {
  it('400 on a missing or identical id and on tickets of two clients', async () => {
    const mine = await f.ticket(await f.client())
    const theirs = await f.ticket(await f.client())
    expect((await f.call('tickets', agent, { sourceTicketId: mine.id })).status).toBe(400)
    expect((await f.call('tickets', agent, { sourceTicketId: mine.id, targetTicketId: mine.id })).status).toBe(400)
    expect((await f.call('tickets', agent, { sourceTicketId: mine.id, targetTicketId: theirs.id })).status).toBe(400)
    expect((await f.call('clients', agent, { sourceId: 1, targetId: 1 })).status).toBe(400)
    expect(await f.count(slugs.tickets, { id: { in: [mine.id, theirs.id] } })).toBe(2)
  }, 60_000)
})

describe('merging clients', () => {
  it('moves everything with chat and pending emails disabled', async () => {
    const source = await f.client()
    const target = await f.client()
    const third = await f.client()
    const own = await f.ticket(source)
    const theirs = await f.ticket(third)
    const message = await f.message(own, { authorType: 'client', authorClient: source.id })
    const rating = await f.feedback(own, source)
    // B21: the source is a guest on somebody else's ticket, and invited somebody.
    const asGuest = await f.collaborator(theirs, source, agent, 'collaborator')
    const invited = await f.collaborator(own, third, source, 'viewer', true)
    const notification = await f.create(slugs.notificationQueue, {
      client: source.id, type: 'ticket', title: 'x', message: 'y',
    })
    await f.create(SUMMARIES, { client: source.id, clientName: 'S', summary: 'derived' })
    const digest = await f.create(SUMMARIES, {
      client: target.id, clientName: 'T', summary: 'derived', generatedAt: new Date().toISOString(),
    })

    const { status, body } = await f.call('clients', agent, { sourceId: source.id, targetId: target.id })

    expect(status).toBe(200)
    expect(body.merged.tickets).toBe(1)
    expect(body.merged.ticketMessages).toBe(1)
    expect(await f.count(slugs.supportClients, { id: { equals: source.id } })).toBe(0)
    const mine = { client: { equals: target.id } }
    expect(await f.ids(slugs.tickets, mine)).toEqual([own.id])
    expect(await f.ids(slugs.ticketMessages, { authorClient: { equals: target.id } })).toEqual([message.id])
    expect(await f.ids(FEEDBACK, mine)).toEqual([rating.id])
    expect(await f.ids(slugs.notificationQueue, mine)).toEqual([notification.id])
    expect(await f.ids(COLLABORATORS, mine)).toEqual([asGuest.id])
    const moved = (await payload.findByID({ collection: COLLABORATORS as never, id: asGuest.id, depth: 0 })) as any
    expect(moved.email).toBe(target.email)
    const invite = (await payload.findByID({ collection: COLLABORATORS as never, id: invited.id, depth: 0 })) as any
    expect(invite.invitedBy).toEqual({ relationTo: slugs.supportClients, value: target.id })
    // Derived from the history: the source's goes, the target's is expired.
    expect(await f.count(SUMMARIES, { client: { equals: source.id } })).toBe(0)
    const expired = (await payload.findByID({ collection: SUMMARIES as never, id: digest.id, depth: 0 })) as any
    expect(expired.generatedAt).toBe(new Date(0).toISOString())
  }, 60_000)

  it('does not duplicate a collaborator row the target already holds', async () => {
    const source = await f.client()
    const target = await f.client()
    const third = await f.client()
    const shared = await f.ticket(third)
    await f.collaborator(shared, source, agent)
    const kept = await f.collaborator(shared, target, agent, 'collaborator')

    const { status } = await f.call('clients', agent, { sourceId: source.id, targetId: target.id })

    expect(status).toBe(200)
    expect(await f.ids(COLLABORATORS, { ticket: { equals: shared.id } })).toEqual([kept.id])
  }, 60_000)

  it('refuses to merge a client into itself written two ways', async () => {
    const only = await f.client()

    const { status } = await f.call('clients', agent, { sourceId: only.id, targetId: String(only.id) })

    expect(status).toBe(400)
    expect(await f.count(slugs.supportClients, { id: { equals: only.id } })).toBe(1)
  }, 60_000)

  it('keeps the source client when a ticket did not actually move', async () => {
    const source = await f.client()
    const target = await f.client()
    const stuck = await f.ticket(source)
    const rating = await f.feedback(stuck, source)

    const updateOne = payload.db.updateOne.bind(payload.db)
    vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args: any) => {
      if (args.collection === FEEDBACK) return rating as any
      return updateOne(args)
    })

    const { status } = await f.call('clients', agent, { sourceId: source.id, targetId: target.id })

    expect(status).toBe(500)
    expect(await f.count(slugs.supportClients, { id: { equals: source.id } })).toBe(1)
    expect(await f.count(FEEDBACK, { client: { equals: source.id } })).toBe(1)
  }, 60_000)
})

describe('without transactions, a merge that failed can be run again', () => {
  const failOnce = (method: 'deleteOne', collection: string) => {
    const original = payload.db[method].bind(payload.db)
    let failed = false
    vi.spyOn(payload.db, method).mockImplementation(async (args: any) => {
      if (args.collection === collection && !failed) {
        failed = true
        throw new Error('injected failure')
      }
      return original(args)
    })
  }

  it('finishes a ticket merge and a client merge on the second try', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const message = await f.message(source)
    await f.feedback(source, owner)
    const body = { sourceTicketId: source.id, targetTicketId: target.id }

    failOnce('deleteOne', slugs.tickets)
    expect((await f.call('tickets', agent, body)).status).toBe(500)
    expect((await f.call('tickets', agent, body)).status).toBe(200)
    expect(await f.ids(slugs.ticketMessages, { id: { equals: message.id }, ticket: { equals: target.id } }))
      .toEqual([message.id])
    expect(await f.count(slugs.tickets, { id: { equals: source.id } })).toBe(0)

    const other = await f.client()
    const clients = { sourceId: owner.id, targetId: other.id }
    vi.restoreAllMocks()
    failOnce('deleteOne', slugs.supportClients)
    expect((await f.call('clients', agent, clients)).status).toBe(500)
    expect((await f.call('clients', agent, clients)).status).toBe(200)
    expect(await f.ids(slugs.tickets, { client: { equals: other.id } })).toEqual([target.id])
    expect(await f.count(slugs.supportClients, { id: { equals: owner.id } })).toBe(0)
  }, 60_000)

  it('keeps the time total right when the first try stopped partway', async () => {
    const owner = await f.client()
    const guest = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const now = new Date().toISOString()
    await f.create(slugs.timeEntries, { ticket: source.id, duration: 15, date: now })
    await f.create(slugs.timeEntries, { ticket: target.id, duration: 20, date: now })
    await f.collaborator(source, guest, agent)
    const body = { sourceTicketId: source.id, targetTicketId: target.id }
    const total = async () =>
      ((await payload.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0 })) as any)
        .totalTimeMinutes

    // After the time entries have moved, before the totals are written.
    const updateOne = payload.db.updateOne.bind(payload.db)
    vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args: any) => {
      if (args.collection === COLLABORATORS) throw new Error('injected failure')
      return updateOne(args)
    })
    expect((await f.call('tickets', agent, body)).status).toBe(500)
    vi.restoreAllMocks()
    // Then at the very end, once the totals are written.
    failOnce('deleteOne', slugs.tickets)
    expect((await f.call('tickets', agent, body)).status).toBe(500)

    expect((await f.call('tickets', agent, body)).status).toBe(200)
    expect(await total()).toBe(35)
  }, 60_000)
})
