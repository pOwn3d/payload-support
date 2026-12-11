import { describe, it, expect } from 'vitest'
import { buildTestPayload } from './buildTestPayload'

const PW = 'test-pw-12345'

/**
 * Simultaneous requests. In-memory SQLite by default; run with
 * `SUPPORT_TEST_POSTGRES_URL` to cover the case that matters, where each create
 * holds a pooled connection and its own transaction.
 */
describe('simultaneous requests', () => {
  // More than the 10 connections of the default Postgres pool.
  const COUNT = 14

  const createAll = async (from: number) => {
    const payload = await buildTestPayload({}, { notifications: true })
    const client = await payload.create({ collection: 'support-clients', data: { email: `num${from}@example.com`, password: PW, firstName: 'N', lastName: 'U', company: 'C' }, overrideAccess: true })
    const tickets: any[] = await Promise.all(
      Array.from({ length: COUNT }, (_, i) =>
        payload.create({ collection: 'tickets', data: { subject: `race ${from + i}`, client: client.id, status: 'open', priority: 'normal' }, overrideAccess: true }),
      ),
    )
    expect(tickets.map((t) => t.ticketNumber).sort()).toEqual(
      Array.from({ length: COUNT }, (_, i) => `TK-${String(from + i).padStart(4, '0')}`),
    )
    const stored = await payload.count({ collection: 'tickets', overrideAccess: true })
    expect(stored.totalDocs).toBe(from + COUNT - 1)
  }

  it('gives distinct numbers to simultaneous creations, from the very first ticket', async () => {
    await createAll(1)
  }, 30_000)

  it('keeps doing so once numbers have been handed out', async () => {
    await createAll(COUNT + 1)
  }, 30_000)

  it('accepts simultaneous client replies without exhausting the connection pool', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const c = await payload.create({ collection: 'support-clients', data: { email: 'burst@example.com', password: PW, firstName: 'B', lastName: 'U', company: 'C' }, overrideAccess: true })
    const user = { ...c, collection: 'support-clients' } as any
    const ticket = await payload.create({ collection: 'tickets', data: { subject: 'burst', client: c.id, status: 'open', priority: 'normal' }, overrideAccess: true })
    await Promise.all(
      Array.from({ length: COUNT }, (_, i) =>
        payload.create({ collection: 'ticket-messages', data: { ticket: ticket.id, body: `reply ${i}`, authorType: 'client' } as any, user, overrideAccess: false }),
      ),
    )
    const stored = await payload.count({ collection: 'ticket-messages', where: { ticket: { equals: ticket.id } }, overrideAccess: true })
    expect(stored.totalDocs).toBe(COUNT)
  }, 30_000)

  it('adds up time entries on the same ticket, simultaneous ones on Postgres', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const c = await payload.create({ collection: 'support-clients', data: { email: 'time@example.com', password: PW, firstName: 'T', lastName: 'I', company: 'C' }, overrideAccess: true })
    const ticket = await payload.create({ collection: 'tickets', data: { subject: 'time', client: c.id, status: 'open', priority: 'normal' }, overrideAccess: true })
    const add = () =>
      payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 5, date: new Date().toISOString() } as any, overrideAccess: true })
    if (process.env.SUPPORT_TEST_POSTGRES_URL) {
      await Promise.all(Array.from({ length: COUNT }, add))
    } else {
      // Default SQLite has no transaction, so nothing can queue concurrent rollups.
      for (let i = 0; i < COUNT; i++) await add()
    }
    const stored: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect(stored.totalTimeMinutes).toBe(5 * COUNT)
  }, 30_000)

  it('recreates a missing counter after the highest existing number', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const c = await payload.create({ collection: 'support-clients', data: { email: 'gone@example.com', password: PW, firstName: 'G', lastName: 'O', company: 'C' }, overrideAccess: true })
    const create = (subject: string): Promise<any> =>
      payload.create({ collection: 'tickets', data: { subject, client: c.id, status: 'open', priority: 'normal' }, overrideAccess: true })
    const before = await create('before')
    await payload.db.deleteMany({ collection: 'support-counters', where: { key: { equals: 'tickets' } } })
    const after = await create('after')
    expect(Number(after.ticketNumber.slice(3))).toBe(Number(before.ticketNumber.slice(3)) + 1)
  }, 30_000)

  const makeAgent = async (payload: any, email: string): Promise<any> => ({
    ...(await payload.create({ collection: 'users', data: { email, password: PW }, overrideAccess: true })),
    collection: 'users',
  })
  const makeClient = (payload: any, email: string, user?: any): Promise<any> =>
    payload.create({
      collection: 'support-clients', data: { email, password: PW, firstName: 'S', lastName: 'I', company: 'C' },
      ...(user ? { user, overrideAccess: false } : { overrideAccess: true }),
    })
  const makeTicket = (payload: any, client: number | string): Promise<any> =>
    payload.create({ collection: 'tickets', data: { subject: 'many', client, status: 'open', priority: 'normal' }, overrideAccess: true })

  it('invites clients created simultaneously by an agent', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const agent = await makeAgent(payload, 'inviter@example.com')
    const created = await Promise.all(Array.from({ length: COUNT }, (_, i) => makeClient(payload, `invite${i}@example.com`, agent)))
    expect(created).toHaveLength(COUNT)
  }, 30_000)

  it('deletes tickets simultaneously under team scoping', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const agent = await makeAgent(payload, 'deleter@example.com')
    const c = await makeClient(payload, 'deleted@example.com')
    const tickets: any[] = []
    for (let i = 0; i < COUNT; i++) tickets.push(await makeTicket(payload, c.id))
    process.env.SUPPORT_TEAM_SCOPING = '1'
    try {
      await Promise.all(tickets.map((t) => payload.delete({ collection: 'tickets', id: t.id, user: agent, overrideAccess: false })))
    } finally {
      delete process.env.SUPPORT_TEAM_SCOPING
    }
    const left = await payload.count({ collection: 'tickets', where: { client: { equals: c.id } }, overrideAccess: true })
    expect(left.totalDocs).toBe(0)
  }, 30_000)

  it('accepts simultaneous low ratings and keeps their alerts', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const c = await makeClient(payload, 'rating@example.com')
    const tickets: any[] = []
    for (let i = 0; i < COUNT; i++) tickets.push(await makeTicket(payload, c.id))
    await Promise.all(
      tickets.map((t) => payload.create({ collection: 'ticket-feedback', data: { ticket: t.id, rating: 1 } as any, overrideAccess: true })),
    )
    await expect.poll(async () => (await payload.count({
      collection: 'admin-notifications' as any, where: { type: { equals: 'satisfaction' } }, overrideAccess: true,
    })).totalDocs, { timeout: 5_000 }).toBe(COUNT)
  }, 30_000)

  it('totals zero after time entries are deleted, simultaneously on Postgres', async () => {
    const payload = await buildTestPayload({}, { notifications: true })
    const c = await makeClient(payload, 'untime@example.com')
    for (let round = 0; round < 3; round++) {
      const ticket = await makeTicket(payload, c.id)
      const entries: any[] = []
      for (let i = 0; i < 2; i++) {
        entries.push(await payload.create({ collection: 'time-entries', data: { ticket: ticket.id, duration: 10, date: new Date().toISOString() } as any, overrideAccess: true }))
      }
      const remove = (entry: any) => payload.delete({ collection: 'time-entries', id: entry.id, overrideAccess: true })
      if (process.env.SUPPORT_TEST_POSTGRES_URL) await Promise.all(entries.map(remove))
      else for (const entry of entries) await remove(entry)
      const stored: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
      expect(stored.totalTimeMinutes).toBe(0)
    }
  }, 30_000)
})
