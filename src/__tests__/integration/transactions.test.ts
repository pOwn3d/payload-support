import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { invalidateSupportSettingsCache } from '../../utils/readSettings'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'

const PW = 'test-pw-12345'

/**
 * Ticket hooks on a transactional database: SQLite with `transactionOptions` by
 * default, Postgres when `SUPPORT_TEST_POSTGRES_URL` is set. Every nested write
 * has to join the transaction of the operation that triggered it.
 */
describe('ticket workflow on a transactional database', () => {
  let payload: Payload
  let client: any
  let agent: any
  let sendEmail: any

  beforeAll(async () => {
    // Host adapters only receive `payload`: they write outside the transaction.
    payload = await buildTestPayload({
      capabilities: {
        threadCleanup: {
          clean: async (p, _ticketId, messageId) => {
            await p.update({ collection: 'ticket-messages', id: messageId, data: { isMarkedAsNoise: true } as any, overrideAccess: true })
          },
        },
        sms: {
          adapter: {
            send: async ({ payload: p, ticket }) => {
              await p.update({ collection: 'tickets', id: ticket!.id as number, data: { chatSession: 'sms-sent' }, overrideAccess: true })
              return { sent: true }
            },
          },
        },
      },
    }, { transactional: true, notifications: true })
    sendEmail = vi.spyOn(payload, 'sendEmail')
    const user = await payload.create({ collection: 'users', data: { email: 'agent-tx@example.com', password: PW }, overrideAccess: true })
    agent = { ...user, collection: 'users' }
    const c = await payload.create({ collection: 'support-clients', data: { email: 'client-tx@example.com', password: PW, firstName: 'C', lastName: 'T', company: 'C' }, overrideAccess: true })
    client = { ...c, collection: 'support-clients' }
    await payload.create({ collection: 'sla-policies', data: { name: 'Default', priority: 'normal', firstResponseTime: 60, resolutionTime: 240, businessHoursOnly: false, isDefault: true }, overrideAccess: true })
    await payload.create({
      collection: 'automation-rules',
      data: {
        name: 'Tag bugs', enabled: true, event: 'ticket_created', matchType: 'all', order: 0,
        conditions: [{ field: 'category', operator: 'equals', value: 'bug' }],
        actions: [{ type: 'add_tag', value: 'bug-critique' }],
      },
      overrideAccess: true,
    })
  }, 60_000)

  // SQLite takes one writer at a time (see the FAQ): background work of a case
  // must not overlap the requests of the next one.
  afterEach(() => new Promise((resolve) => setTimeout(resolve, 300)))

  const read = (id: number | string): Promise<any> =>
    payload.findByID({ collection: 'tickets', id, depth: 0, overrideAccess: true })

  const open = (data: Record<string, unknown> = {}): Promise<any> =>
    payload.create({ collection: 'tickets', data: { subject: 'tx', client: client.id, status: 'open', priority: 'normal', category: 'bug', ...data } as any, overrideAccess: true })

  const subjects = (): string[] => sendEmail.mock.calls.map(([mail]: any) => mail.subject)

  /** Runs `act` while tickets refuse the writes matched by `refused`. */
  const refusing = async (refused: (data: any) => boolean, act: () => Promise<unknown>) => {
    const hooks = payload.collections.tickets.config.hooks.beforeChange
    const hook = ({ data }: any) => {
      if (refused(data)) throw new Error('nested write refused')
      return data
    }
    hooks.push(hook)
    try {
      await act()
    } finally {
      hooks.splice(hooks.indexOf(hook), 1)
    }
  }

  // Long enough for anything wrongly sent after a rollback to show up.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500))

  /** Lets the emails of the previous writes go out, then forgets them. */
  const forgetEmails = async () => {
    await settle()
    sendEmail.mockClear()
  }

  const reply = (ticket: number | string, user: any): Promise<any> =>
    payload.create({
      collection: 'ticket-messages',
      data: { ticket, body: 'hello', authorType: user.collection === 'users' ? 'admin' : 'client' } as any,
      user,
      overrideAccess: false,
    })

  it('keeps a new ticket, with its SLA deadlines and automation rules', async () => {
    const t = await open()
    const stored = await read(t.id)
    expect(stored.slaFirstResponseDue).toBeTruthy()
    expect(stored.slaResolutionDue).toBeTruthy()
    expect(stored.slaPolicy).toBeTruthy()
    expect(stored.tags).toEqual(['bug-critique'])
  }, 15_000)

  it('records an agent reply, then the resolution', async () => {
    const t = await open()
    await reply(t.id, agent)
    const replied = await read(t.id)
    expect(replied.status).toBe('waiting_client')
    expect(replied.firstResponseAt).toBeTruthy()
    expect(replied.slaFirstResponseBreached).toBe(false)
    expect(replied.slaPausedAt).toBeTruthy()

    await payload.update({ collection: 'tickets', id: t.id, data: { status: 'resolved' }, user: agent, overrideAccess: false })
    const resolved = await read(t.id)
    expect(resolved.status).toBe('resolved')
    expect(resolved.resolvedAt).toBeTruthy()
    expect(resolved.slaPausedAt).toBeFalsy()
    expect(resolved.slaResolutionBreached).toBe(false)

    const log = await payload.find({ collection: 'ticket-activity-log', where: { ticket: { equals: t.id } }, limit: 50, depth: 0, overrideAccess: true })
    expect(log.docs.length).toBeGreaterThan(0)
  }, 15_000)

  it('still restricts a client update, while the hooks write on the client behalf', async () => {
    const t = await open()
    await payload.update({
      collection: 'tickets', id: t.id,
      data: { status: 'resolved', priority: 'urgent', billedAmount: 999 } as any,
      user: client, overrideAccess: false,
    })
    const closed = await read(t.id)
    expect(closed.status).toBe('resolved')
    expect(closed.priority).toBe('normal')
    expect(closed.billedAmount).toBeFalsy()
    // Server-owned fields, written by hooks during the client's own request.
    expect(closed.resolvedAt).toBeTruthy()
    expect(closed.slaResolutionBreached).toBe(false)

    await reply(t.id, client)
    const reopened = await read(t.id)
    expect(reopened.status).toBe('open')
    expect(reopened.lastClientMessageAt).toBeTruthy()
  }, 15_000)

  it('ignores an automation action with an invalid value instead of losing the ticket', async () => {
    const rule = await payload.create({
      collection: 'automation-rules',
      data: {
        name: 'Broken', enabled: true, event: 'ticket_created', matchType: 'all', order: 1,
        conditions: [{ field: 'subject', operator: 'equals', value: 'broken rule' }],
        actions: [
          { type: 'set_priority', value: 'not-a-priority' },
          { type: 'assign', value: '999999' },
          { type: 'assign', value: 'nobody' },
          { type: 'set_category', value: 'question' },
        ],
      },
      overrideAccess: true,
    })
    const t = await open({ subject: 'broken rule' })
    const stored = await read(t.id)
    expect(stored.category).toBe('question')
    expect(stored.priority).toBe('normal')
    await payload.delete({ collection: 'automation-rules', id: rule.id, overrideAccess: true })
  }, 15_000)

  const assignRule = (subject: string, value: string, event = 'ticket_created') =>
    payload.create({
      collection: 'automation-rules',
      data: {
        name: `Assign ${subject}`, enabled: true, event, matchType: 'all', order: 2,
        conditions: [{ field: 'subject', operator: 'equals', value: subject }],
        actions: [{ type: 'assign', value }],
      } as any,
      overrideAccess: true,
    })

  const dropRule = (id: number | string) =>
    payload.delete({ collection: 'automation-rules', id, overrideAccess: true })

  let accounts = 0
  const account = (): Promise<any> =>
    payload.create({ collection: 'users', data: { email: `other-${++accounts}@example.com`, password: PW }, overrideAccess: true })

  /**
   * The agent a rule names, and the one the ticket is already assigned to: were
   * they the same, a rule doing nothing would go unseen.
   */
  const twoAgents = async () => ({ named: await account(), byDefault: await account() })

  it('assigns the agent named by a rule when the ticket is created', async () => {
    const { named } = await twoAgents()
    const rule = await assignRule('assign on create', String(named.id))
    const t = await open({ subject: 'assign on create' })
    expect((await read(t.id)).assignedTo).toBe(named.id)
    await dropRule(rule.id)
  }, 15_000)

  it('assigns the agent named by a rule when the ticket is updated', async () => {
    const { named, byDefault } = await twoAgents()
    const t = await open({ subject: 'assign on update', assignedTo: byDefault.id })
    expect((await read(t.id)).assignedTo).toBe(byDefault.id)
    const rule = await assignRule('assign on update', String(named.id), 'ticket_updated')
    await payload.update({ collection: 'tickets', id: t.id, data: { priority: 'high' }, user: agent, overrideAccess: false })
    const stored = await read(t.id)
    expect(stored.priority).toBe('high')
    expect(stored.assignedTo).toBe(named.id)
    await dropRule(rule.id)
  }, 15_000)

  it.each([
    ['a trailing space', (id: number) => `${id} `],
    ['a leading space', (id: number) => ` ${id}`],
    ['a leading zero', (id: number) => `0${id}`],
    ['a trailing .0', (id: number) => `${id}.0`],
    ['an exponent', (id: number) => `${id}e0`],
    ['a decimal', () => '1.5'],
    ['zero', () => '0'],
    ['a negative number', () => '-1'],
    ['one past the largest id', () => '2147483648'],
    ['a huge number', () => '99999999999'],
  ])('keeps the ticket and ignores an assignment written with %s', async (label, write) => {
    const { named, byDefault } = await twoAgents()
    const subject = `assign with ${label}`
    const rule = await assignRule(subject, write(named.id))
    const t = await open({ subject, assignedTo: byDefault.id })
    const stored = await read(t.id)
    expect(stored.subject).toBe(subject)
    expect(stored.assignedTo).toBe(byDefault.id)
    await dropRule(rule.id)
  }, 15_000)

  it('reports an error rather than an id when a nested write rolls the ticket back', async () => {
    await forgetEmails()
    await refusing(
      (data) => data.subject === 'doomed' && Boolean(data.slaFirstResponseDue),
      () => expect(open({ subject: 'doomed' })).rejects.toThrow(),
    )
    await settle()
    const left = await payload.count({ collection: 'tickets', where: { subject: { equals: 'doomed' } }, overrideAccess: true })
    expect(left.totalDocs).toBe(0)
    expect(subjects()).toEqual([])
  }, 15_000)

  it.each([
    ['the status write', (data: any) => data.status === 'waiting_client'],
    ['the first response write', (data: any) => Boolean(data.firstResponseAt)],
  ])('sends and records nothing for a reply rolled back by %s', async (_label, refused) => {
    const t = await open({ subject: 'doomed reply' })
    await forgetEmails()
    await refusing(
      (data) => data.subject === 'doomed reply' && refused(data),
      () => expect(payload.create({
        collection: 'ticket-messages',
        data: { ticket: t.id, body: 'never sent', authorType: 'admin', notifyBySms: true, smsTo: '+33600000000' } as any,
        user: agent, overrideAccess: false,
      })).rejects.toThrow(),
    )
    await settle()
    const left = await payload.count({ collection: 'ticket-messages', where: { ticket: { equals: t.id } }, overrideAccess: true })
    expect(left.totalDocs).toBe(0)
    const stored = await read(t.id)
    expect(stored.firstResponseAt).toBeFalsy()
    expect(stored.status).toBe('open')
    expect(stored.chatSession).toBeFalsy()
    expect(subjects()).toEqual([])
  }, 15_000)

  it('stops logging the changes of an update once one log has rolled it back', async () => {
    const t = await open()
    const hooks = (payload.collections['ticket-activity-log'].config.hooks.beforeChange ??= [])
    const hook = ({ data }: any) => {
      if (data.action === 'status_changed') throw new Error('log refused')
      return data
    }
    hooks.push(hook)
    try {
      await expect(payload.update({ collection: 'tickets', id: t.id, data: { status: 'escalated', priority: 'high' }, user: agent, overrideAccess: false })).rejects.toThrow()
    } finally {
      hooks.splice(hooks.indexOf(hook), 1)
    }
    const logs = await payload.count({ collection: 'ticket-activity-log', where: { and: [{ ticket: { equals: t.id } }, { action: { equals: 'priority_changed' } }] }, overrideAccess: true })
    expect(logs.totalDocs).toBe(0)
  }, 15_000)

  it('reports an error when deleting a time entry is rolled back', async () => {
    const t = await open({ subject: 'kept time' })
    const entry = await payload.create({ collection: 'time-entries', data: { ticket: t.id, duration: 10, date: new Date().toISOString() } as any, overrideAccess: true })
    await refusing(
      (data) => data.subject === 'kept time' && data.totalTimeMinutes === 0,
      () => expect(payload.delete({ collection: 'time-entries', id: entry.id, overrideAccess: true })).rejects.toThrow(),
    )
    await expect(payload.findByID({ collection: 'time-entries', id: entry.id, overrideAccess: true })).resolves.toBeTruthy()
  }, 15_000)

  /** Runs `act` while one hook of a collection refuses what `refused` matches. */
  const failing = async (collection: string, name: 'beforeChange' | 'beforeDelete' | 'beforeOperation', refused: (args: any) => boolean | Promise<boolean>, act: () => Promise<unknown>) => {
    const hooks: any[] = ((payload.collections as any)[collection].config.hooks[name] ??= [])
    const hook = async (args: any) => {
      if (await refused(args)) throw new Error('refused')
    }
    hooks.push(hook)
    try {
      await act()
    } finally {
      hooks.splice(hooks.indexOf(hook), 1)
    }
  }
  const four = async (subject: string) => {
    const tickets: any[] = []
    for (let i = 0; i < 4; i++) tickets.push(await open({ subject }))
    return tickets
  }

  const moments = [['after the others are done', 400], ['while the others are running', 0]] as const
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('writes no total outside the transaction once a bulk time edit is rolled back', async () => {
    const t = await open()
    for (const duration of [10, 20, 30]) {
      await payload.create({ collection: 'time-entries', data: { ticket: t.id, duration, date: new Date().toISOString() } as any, context: { skipAutomation: true }, overrideAccess: true })
    }
    let writes = 0
    const hooks = payload.collections.tickets.config.hooks.beforeChange
    hooks.push(async ({ data, originalDoc }) => {
      if (originalDoc?.id !== t.id) return data
      writes++
      throw new Error('rollup refused')
    })
    try {
      await expect(payload.update({ collection: 'time-entries', where: { ticket: { equals: t.id } }, data: { duration: 5 } as any, overrideAccess: true })).rejects.toThrow()
    } finally {
      hooks.pop()
    }
    expect(writes).toBe(1)
    expect((await read(t.id)).totalTimeMinutes).toBe(60)
  }, 15_000)

  it.each(moments)('announces no ticket as updated when a bulk update is rolled back %s', async (_label, delay) => {
    const subject = `bulk update ${delay}`
    const tickets = await four(subject)
    await forgetEmails()
    const logged = async () => (await payload.count({ collection: 'ticket-activity-log', where: { ticket: { in: tickets.map((t) => t.id) } }, overrideAccess: true })).totalDocs
    const before = await logged()
    await failing('ticket-activity-log', 'beforeChange', async ({ data }) => {
      if (data.action !== 'status_changed' || String(data.ticket) !== String(tickets[1].id)) return false
      await wait(delay)
      return true
    }, () =>
      expect(payload.update({ collection: 'tickets', where: { subject: { equals: subject } }, data: { status: 'resolved' }, user: agent, overrideAccess: false })).rejects.toThrow('rolled back'),
    )
    await settle()
    for (const t of tickets) expect((await read(t.id)).status).toBe('open')
    expect(await logged()).toBe(before)
    expect(subjects()).toEqual([])
  }, 15_000)

  it.each(moments)('deletes nothing and announces no deletion when a bulk delete is rolled back %s', async (_label, delay) => {
    const subject = `bulk delete ${delay}`
    const tickets = await four(subject)
    for (const t of tickets) await reply(t.id, agent)
    const children = async () => {
      const where = { ticket: { in: tickets.map((t) => t.id) } }
      const counts: number[] = []
      for (const collection of ['ticket-messages', 'ticket-activity-log'] as const) {
        counts.push((await payload.count({ collection, where, overrideAccess: true })).totalDocs)
      }
      return counts
    }
    await settle()
    const before = await children()
    await failing('tickets', 'beforeDelete', async ({ id, req }) => {
      if (String(id) !== String(tickets[1].id)) return false
      await wait(delay)
      await req.payload.findByID({ collection: 'tickets', id: 999999, req }).catch(() => {})
      return false
    }, () =>
      expect(payload.delete({ collection: 'tickets', where: { subject: { equals: subject } }, user: agent, overrideAccess: false })).rejects.toThrow('rolled back'),
    )
    for (const t of tickets) expect((await read(t.id)).id).toBe(t.id)
    expect(await children()).toEqual(before)
  }, 15_000)

  it('sends no confirmation for a ticket refused after a failed read', async () => {
    const assignee: any = await payload.create({ collection: 'users', data: { email: 'cold@example.com', password: PW }, overrideAccess: true })
    // Without an SLA policy no nested ticket update reads the settings first: the
    // read that fails is the one of the confirmation email itself.
    await payload.update({ collection: 'sla-policies', where: { isDefault: { equals: true } }, data: { isDefault: false, priority: 'low' } as any, overrideAccess: true })
    await forgetEmails()
    invalidateSupportSettingsCache()
    try {
      await failing('payload-preferences', 'beforeOperation', ({ operation }) => operation === 'read', () =>
        expect(open({ subject: 'refused ticket', assignedTo: assignee.id })).rejects.toThrow(),
      )
    } finally {
      await payload.update({ collection: 'sla-policies', where: { name: { equals: 'Default' } }, data: { isDefault: true, priority: 'normal' } as any, overrideAccess: true })
    }
    await settle()
    expect((await payload.count({ collection: 'tickets', where: { subject: { equals: 'refused ticket' } }, overrideAccess: true })).totalDocs).toBe(0)
    expect(subjects()).toEqual([])
  }, 15_000)

  it('emails a working password link to a client created by an agent', async () => {
    sendEmail.mockClear()
    await payload.create({
      collection: 'support-clients',
      data: { email: 'invited@example.com', password: PW, firstName: 'I', lastName: 'N', company: 'C' },
      user: agent, overrideAccess: false,
    })
    await expect.poll(() => subjects(), { timeout: 5_000 }).toContain('Activez votre compte support')
    const mail = sendEmail.mock.calls.find(([m]: any) => m.to === 'invited@example.com')![0]
    const token = /reset-password\?token=([0-9a-f]+)/.exec(mail.html)?.[1]
    expect(token).toBeTruthy()
    await expect(
      payload.resetPassword({ collection: 'support-clients', data: { token: token!, password: 'new-pw-12345' }, overrideAccess: true }),
    ).resolves.toBeTruthy()
  }, 15_000)

  it('keeps the alert raised by a low rating', async () => {
    const t = await open()
    await payload.create({ collection: 'ticket-feedback', data: { ticket: t.id, rating: 1 } as any, overrideAccess: true })
    await expect.poll(async () => (await payload.count({
      collection: 'admin-notifications' as any, where: { type: { equals: 'satisfaction' } }, overrideAccess: true,
    })).totalDocs, { timeout: 5_000 }).toBe(1)
  }, 15_000)

  it('leaves a malformed ticket id to the field validation', async () => {
    await expect(reply('not-an-id', agent)).rejects.toMatchObject({ name: 'ValidationError' })
  }, 15_000)

  it('records the delivery of the reply email', async () => {
    const t = await open()
    const message = await reply(t.id, agent)
    await expect.poll(async () => {
      const m: any = await payload.findByID({ collection: 'ticket-messages', id: message.id, depth: 0, overrideAccess: true })
      return m.emailSentAt
    }, { timeout: 5_000 }).toBeTruthy()
  }, 15_000)

  it('lets host adapters read and write the records of the request', async () => {
    const t = await open()
    const answer = await payload.create({
      collection: 'ticket-messages',
      data: { ticket: t.id, body: 'sms please', authorType: 'admin', notifyBySms: true, smsTo: '+33600000000' } as any,
      user: agent, overrideAccess: false,
    })
    expect(answer.id).toBeTruthy()
    await expect.poll(async () => (await read(t.id)).chatSession, { timeout: 5_000 }).toBe('sms-sent')

    const message = await reply(t.id, client)
    await expect.poll(async () => {
      const m: any = await payload.findByID({ collection: 'ticket-messages', id: message.id, depth: 0, overrideAccess: true })
      return m.isMarkedAsNoise
    }, { timeout: 5_000 }).toBe(true)
  }, 15_000)
})
