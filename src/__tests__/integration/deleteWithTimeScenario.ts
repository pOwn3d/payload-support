import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import type { Payload, PayloadRequest } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { createDeleteAccountEndpoint } from '../../endpoints/delete-account'
import { DEFAULT_SLUGS } from '../../utils/slugs'

const PW = 'test-pw-12345'

/** The actions that write to the ticket, one at a time and then together. */
const RULES: Record<string, (agent: string) => Array<{ type: string; value: string }>> = {
  priority: () => [{ type: 'set_priority', value: 'high' }],
  tag: () => [{ type: 'add_tag', value: 'facturable' }],
  assign: (agent) => [{ type: 'assign', value: agent }],
  status: () => [{ type: 'set_status', value: 'resolved' }],
  all: (agent) => [...RULES.priority(agent), ...RULES.tag(agent), ...RULES.assign(agent)],
}

/**
 * Deleting a time entry updates its ticket, so an automation rule on
 * `ticket_updated` writes to the ticket, and logs that write, in the middle of
 * the delete cascade. The ticket still has to go.
 */
export function deletesTicketsWithTimeUnderARule(transactional: boolean): void {
  let payload: Payload
  let agent: any
  let clients = 0

  const account = (email: string): Promise<any> =>
    payload.create({ collection: 'users', data: { email, password: PW }, overrideAccess: true })

  beforeAll(async () => {
    payload = await buildTestPayload({ features: { chat: true, pendingEmails: true, mcp: true } }, { transactional })
    const named = await account('named@example.com')
    // The newest account takes new tickets, so the rule has something to change.
    agent = { ...(await account('default@example.com')), collection: 'users' }
    await payload.create({
      collection: 'automation-rules',
      data: { name: 'Reassign', enabled: true, event: 'ticket_updated', matchType: 'all', order: 0, actions: [{ type: 'assign', value: String(named.id) }] } as any,
      overrideAccess: true,
    })
  }, 60_000)

  // SQLite takes one writer at a time: let the background work of a case finish.
  afterEach(() => new Promise((resolve) => setTimeout(resolve, 300)))

  /** A ticket with logged time, which the rule has not touched yet. */
  const ticketWithTime = async () => {
    const email = `timed-${++clients}@example.com`
    const client: any = await payload.create({ collection: 'support-clients', data: { email, password: PW, firstName: 'T', lastName: 'M', company: 'C' }, overrideAccess: true })
    const ticket: any = await payload.create({ collection: 'tickets', data: { subject: email, client: client.id, status: 'open' } as any, overrideAccess: true })
    await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 10, date: new Date().toISOString() } as any, overrideAccess: true })
    // Creating the entry fired the rule: put the default agent back, rule aside.
    await payload.update({ collection: 'tickets', id: ticket.id, data: { assignedTo: agent.id }, context: { skipAutomation: true }, overrideAccess: true })
    return { client, ticket }
  }

  const left = async (ticket: number | string) => {
    const count = async (collection: string, field: string) =>
      (await payload.count({ collection: collection as never, where: { [field]: { equals: ticket } }, overrideAccess: true })).totalDocs
    return {
      tickets: await count('tickets', 'id'),
      timeEntries: await count('time-entries', 'ticket'),
      activity: await count('ticket-activity-log', 'ticket'),
    }
  }
  const nothing = { tickets: 0, timeEntries: 0, activity: 0 }

  it('deletes the ticket', async () => {
    const { ticket } = await ticketWithTime()
    await payload.delete({ collection: 'tickets', id: ticket.id, user: agent, overrideAccess: false })
    expect(await left(ticket.id)).toEqual(nothing)
  }, 15_000)

  it('deletes the ticket selected in the list', async () => {
    const { ticket } = await ticketWithTime()
    const result = await payload.delete({ collection: 'tickets', where: { id: { in: [ticket.id] } }, user: agent, overrideAccess: false })
    expect(result.errors).toEqual([])
    expect(await left(ticket.id)).toEqual(nothing)
  }, 15_000)

  const erase = async (client: any) => {
    const req = {
      payload,
      context: {},
      user: { ...client, collection: DEFAULT_SLUGS.supportClients },
      json: async () => ({ confirmPassword: PW }),
    } as unknown as PayloadRequest

    const response = await createDeleteAccountEndpoint(DEFAULT_SLUGS).handler!(req)
    expect(response.status).toBe(200)
    expect((await payload.count({ collection: 'support-clients', where: { id: { equals: client.id } }, overrideAccess: true })).totalDocs).toBe(0)
  }

  it('erases the client account', async () => {
    const { client, ticket } = await ticketWithTime()
    await erase(client)
    expect(await left(ticket.id)).toEqual(nothing)
  }, 15_000)

  it('does not hand a ticket being deleted to the rules', async () => {
    const { ticket } = await ticketWithTime()
    // The mails of the setup leave once its writes are committed.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const sendEmail = vi.spyOn(payload, 'sendEmail')
    await payload.delete({ collection: 'tickets', id: ticket.id, user: agent, overrideAccess: false })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(sendEmail.mock.calls.map(([mail]) => (mail as { subject?: string }).subject)).toEqual([])
    sendEmail.mockRestore()
  }, 15_000)

  it('never keeps a total for time that is gone when the deletion fails', async () => {
    const { ticket } = await ticketWithTime()
    const deleteOne = payload.db.deleteOne.bind(payload.db)
    const spy = vi.spyOn(payload.db, 'deleteOne').mockImplementation(((args: any) => {
      if (args.collection === 'tickets') throw new Error('refused by the database')
      return deleteOne(args)
    }) as typeof payload.db.deleteOne)
    await expect(payload.delete({ collection: 'tickets', id: ticket.id, overrideAccess: true })).rejects.toThrow('refused by the database')
    spy.mockRestore()

    const after: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    const entries = await payload.find({ collection: 'time-entries', where: { ticket: { equals: ticket.id } }, overrideAccess: true })
    expect(entries.totalDocs).toBe(transactional ? 1 : 0)
    expect(after.totalTimeMinutes).toBe(transactional ? 10 : 0)
  }, 15_000)

  it('still totals the time of another ticket while one is being deleted', async () => {
    const { ticket } = await ticketWithTime()
    const entries = await payload.find({ collection: 'time-entries', where: { ticket: { equals: ticket.id } }, overrideAccess: true })
    // What a host hook deleting elsewhere with the request of the cascade carries.
    await payload.delete({ collection: 'time-entries', id: entries.docs[0].id, context: { supportDeletedWithTicket: 'another ticket' }, overrideAccess: true })
    const after: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect(after.totalTimeMinutes).toBe(0)
  }, 15_000)

  it('lets a ticket hook delete another entry of the same ticket', async () => {
    const { ticket } = await ticketWithTime()
    await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 5, date: new Date().toISOString() } as any, context: { skipAutomation: true }, overrideAccess: true })
    const [first, second] = (await payload.find({ collection: 'time-entries', where: { ticket: { equals: ticket.id } }, overrideAccess: true })).docs
    const hooks = payload.collections.tickets.config.hooks.afterChange
    let pending = true
    hooks.push(async ({ doc, req }) => {
      if (!pending || doc.id !== ticket.id) return
      pending = false
      await req.payload.delete({ collection: 'time-entries', id: second.id, req, overrideAccess: true })
    })
    try {
      // No rule: its own nested update would run the hook above with another `req`.
      await payload.delete({ collection: 'time-entries', id: first.id, context: { skipAutomation: true }, overrideAccess: true })
    } finally {
      hooks.pop()
    }
    expect((await left(ticket.id)).timeEntries).toBe(0)
  }, 15_000)

  it('still totals the time after one update of a selection failed', async () => {
    const { ticket } = await ticketWithTime()
    await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 5, date: new Date().toISOString() } as any, context: { skipAutomation: true }, overrideAccess: true })
    const update = payload.update.bind(payload)
    let failures = 0
    const spy = vi.spyOn(payload, 'update').mockImplementation((async (args: any) => {
      if (args.collection === 'tickets' && failures === 0) {
        failures++
        throw new Error('first rollup refused')
      }
      return update(args)
    }) as typeof payload.update)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await payload.delete({ collection: 'time-entries', where: { ticket: { equals: ticket.id } }, context: { skipAutomation: true }, overrideAccess: true })
      expect(logged).toHaveBeenCalledWith('[support] Failed to recalculate ticket time after delete:', expect.objectContaining({ message: 'first rollup refused' }))
    } finally {
      spy.mockRestore()
      logged.mockRestore()
    }
    const after: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect(after.totalTimeMinutes).toBe(0)
  }, 15_000)

  describe.each(Object.entries(RULES))('with several rows of each kind, rule: %s', (_name, actions) => {
    beforeAll(async () => {
      await payload.delete({ collection: 'automation-rules', where: { id: { exists: true } }, overrideAccess: true })
      await payload.create({
        collection: 'automation-rules',
        data: { name: 'Matrix', enabled: true, event: 'ticket_updated', matchType: 'all', order: 0, actions: actions(String(agent.id)) } as any,
        overrideAccess: true,
      })
    })

    const add = (collection: string, data: Record<string, unknown>): Promise<any> =>
      payload.create({ collection: collection as never, data: data as never, context: { skipAutomation: true }, overrideAccess: true })

    /**
     * Two linked, tagged tickets of one client, each with two rows of every kind
     * that points at it. `entries` sets how much logged time each one has.
     */
    const clientWithTwoTickets = async (entries = [2, 2]) => {
      const email = `matrix-${++clients}@example.com`
      const client = await add('support-clients', { email, password: PW, firstName: 'T', lastName: 'M', company: 'C' })
      const tickets = []
      for (const n of [1, 2]) tickets.push(await add('tickets', { subject: `${email} ${n}`, client: client.id, status: 'open', tags: ['seo', 'design'] }))
      for (const [index, ticket] of tickets.entries()) {
        for (let n = 0; n < entries[index]; n++) await add('time-entries', { ticket: ticket.id, duration: 10, date: new Date().toISOString() })
        for (const n of [1, 2]) {
          await add('ticket-messages', { ticket: ticket.id, body: `m${n}`, authorType: 'admin', skipNotification: true })
          await add('ticket-activity-log', { ticket: ticket.id, action: `a${n}` })
          await add('support-reply-drafts', { ticket: ticket.id, body: `d${n}` })
          await add('chat-messages', { ticket: ticket.id, client: client.id, session: email, senderType: 'client', message: `c${n}` })
          await add('notification-queue', { ticket: ticket.id, client: client.id })
        }
        await add('satisfaction-surveys', { ticket: ticket.id, client: client.id, rating: 5 })
      }
      // Linked both ways, as a split leaves them, and one marked as merged into the other.
      const [first, second] = tickets
      const link = (id: number, data: Record<string, unknown>) =>
        payload.update({ collection: 'tickets', id, data: data as any, context: { skipAutomation: true }, overrideAccess: true })
      await link(first.id, { relatedTickets: [second.id], mergedInto: second.id })
      await link(second.id, { relatedTickets: [first.id] })
      return { client, ids: tickets.map((t) => t.id as number) }
    }

    const allGone = async (ids: number[]) => {
      for (const id of ids) {
        expect(await left(id)).toEqual(nothing)
        for (const collection of ['ticket-messages', 'satisfaction-surveys', 'support-reply-drafts']) {
          expect((await payload.count({ collection: collection as never, where: { ticket: { equals: id } }, overrideAccess: true })).totalDocs, collection).toBe(0)
        }
      }
    }

    it('deletes one ticket and leaves the other whole', async () => {
      const { ids } = await clientWithTwoTickets()
      await payload.delete({ collection: 'tickets', id: ids[0], user: agent, overrideAccess: false })
      await allGone([ids[0]])
      const other: any = await payload.findByID({ collection: 'tickets', id: ids[1], depth: 0, overrideAccess: true })
      expect([...other.tags].sort()).toEqual(expect.arrayContaining(['design', 'seo']))
      expect(new Set(other.tags).size).toBe(other.tags.length)
    }, 15_000)

    it('deletes the time entries of one ticket selected in their list', async () => {
      const { ids } = await clientWithTwoTickets()
      // A summary already cached: the rule that resolves the ticket would start one
      // in the background, whose own write races the deletion without transactions.
      await payload.update({ collection: 'tickets', id: ids[0], data: { aiSummary: 'cached' } as any, context: { skipAutomation: true }, overrideAccess: true })
      const result = await payload.delete({ collection: 'time-entries', where: { ticket: { equals: ids[0] } }, user: agent, overrideAccess: false })
      expect(result.errors).toEqual([])
      expect((await left(ids[0])).timeEntries).toBe(0)
      const read = (): Promise<any> => payload.findByID({ collection: 'tickets', id: ids[0], depth: 0, overrideAccess: true })
      const after = await read()
      expect(after.tags).toEqual(expect.arrayContaining(['design', 'seo']))
      expect(new Set(after.tags).size).toBe(after.tags.length)
      expect(after.relatedTickets).toEqual([ids[1]])
      expect(after.totalTimeMinutes).toBe(0)
      await payload.update({ collection: 'tickets', id: ids[0], data: { subject: 'edited afterwards' } as any, overrideAccess: true })
      expect((await read()).subject).toBe('edited afterwards')
    }, 15_000)

    it('deletes both tickets selected in the list', async () => {
      const { ids } = await clientWithTwoTickets()
      const result = await payload.delete({ collection: 'tickets', where: { id: { in: ids } }, user: agent, overrideAccess: false })
      expect(result.errors).toEqual([])
      await allGone(ids)
    }, 15_000)

    // The ticket with less to delete is gone while the other is still being emptied.
    it.each([[[1, 8]], [[8, 1]]])('deletes linked tickets with %j time entries', async (entries) => {
      const { ids } = await clientWithTwoTickets(entries)
      const result = await payload.delete({ collection: 'tickets', where: { id: { in: ids } }, user: agent, overrideAccess: false })
      expect(result.errors).toEqual([])
      await allGone(ids)
      const other = await clientWithTwoTickets(entries)
      await erase(other.client)
      await allGone(other.ids)
    }, 30_000)

    it('erases the client account', async () => {
      const { client, ids } = await clientWithTwoTickets()
      for (const [index, ticket] of ids.entries()) {
        const guest = await add('support-clients', { email: `guest-${index}-${client.email}`, password: PW, firstName: 'G', lastName: 'M', company: 'C' })
        await add('ticket-collaborators', { ticket, client: guest.id, invitedBy: { relationTo: 'support-clients', value: client.id } })
        await add('ticket-feedback', { ticket, client: client.id, rating: 5 })
      }
      for (const n of [1, 2]) {
        await add('pending-emails', { senderEmail: client.email, subject: `p${n}`, body: 'b', client: client.id })
        await add('client-summaries', { client: client.id })
        await add('auth-logs', { email: client.email, action: 'login' })
        await add('email-logs', { status: 'success', recipientEmail: client.email })
      }
      await erase(client)
      await allGone(ids)
      for (const collection of ['chat-messages', 'notification-queue', 'ticket-feedback', 'pending-emails', 'client-summaries']) {
        expect((await payload.count({ collection: collection as never, where: { client: { equals: client.id } }, overrideAccess: true })).totalDocs, collection).toBe(0)
      }
    }, 15_000)
  })
}
