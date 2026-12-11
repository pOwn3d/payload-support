import { describe, it, expect, beforeAll } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'

const PW = 'test-pw-12345'

/**
 * Without transactions (the SQLite default, forced off on Postgres), a write returns only once its admin
 * notification is stored: a serverless host may freeze the process right after.
 */
describe('admin notifications without transactions', () => {
  let payload: Payload
  let client: any
  let agent: any

  beforeAll(async () => {
    payload = await buildTestPayload({}, { transactional: false, notifications: true })
    const user = await payload.create({ collection: 'users', data: { email: 'agent-notif@example.com', password: PW }, overrideAccess: true })
    agent = { ...user, collection: 'users' }
    const c = await payload.create({ collection: 'support-clients', data: { email: 'client-notif@example.com', password: PW, firstName: 'C', lastName: 'N', company: 'C' }, overrideAccess: true })
    client = { ...c, collection: 'support-clients' }
    await payload.create({ collection: 'sla-policies', data: { name: 'Default', priority: 'normal', firstResponseTime: 60, resolutionTime: 240, businessHoursOnly: false, isDefault: true }, overrideAccess: true })
    // A slow host collection, so that a notification nobody awaits is still missing.
    const hooks: any[] = ((payload.collections as any)['admin-notifications'].config.hooks.beforeChange ??= [])
    hooks.push(async () => new Promise<void>((resolve) => setTimeout(resolve, 300)))
  }, 60_000)

  const stored = async (type: string): Promise<number> =>
    (await payload.count({ collection: 'admin-notifications' as any, where: { type: { equals: type } }, overrideAccess: true })).totalDocs

  const open = (): Promise<any> =>
    payload.create({ collection: 'tickets', data: { subject: 'notif', client: client.id, status: 'open', priority: 'normal', category: 'bug' } as any, overrideAccess: true })

  const reply = (ticket: number | string, user: any): Promise<unknown> =>
    payload.create({
      collection: 'ticket-messages',
      data: { ticket, body: 'hello', authorType: user.collection === 'users' ? 'admin' : 'client' } as any,
      user,
      overrideAccess: false,
    })

  it('stores the new ticket notification before the creation returns', async () => {
    const before = await stored('new_ticket')
    await open()
    expect(await stored('new_ticket')).toBe(before + 1)
  }, 15_000)

  it('stores the client reply notification before the reply returns', async () => {
    const t = await open()
    await reply(t.id, client)
    const before = await stored('client_message')
    await reply(t.id, client)
    expect(await stored('client_message')).toBe(before + 1)
  }, 15_000)

  it('stores the low rating alert before the rating returns', async () => {
    const t = await open()
    const before = await stored('satisfaction')
    await payload.create({ collection: 'ticket-feedback', data: { ticket: t.id, rating: 1 } as any, overrideAccess: true })
    expect(await stored('satisfaction')).toBe(before + 1)
  }, 15_000)

  it('stores the SLA breach alert before the late reply returns', async () => {
    const t = await open()
    await payload.update({ collection: 'tickets', id: t.id, data: { slaFirstResponseDue: new Date(Date.now() - 3_600_000).toISOString() } as any, overrideAccess: true })
    const before = await stored('sla_alert')
    await reply(t.id, agent)
    expect(await stored('sla_alert')).toBe(before + 1)
  }, 15_000)
})
