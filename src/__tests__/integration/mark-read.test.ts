import { describe, it, expect, vi } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { TICKET_TAGS } from '../../utils/ticketTags'

/** Reading a ticket is not a change to it: `updatedAt` drives the badge and the auto-close. */
describe('POST /support/mark-read', () => {
  it('records the staff read and leaves updatedAt alone; refuses everyone else', async () => {
    const payload = await buildTestPayload()
    const agent = await payload.create({ collection: 'users', data: { email: 'reader@example.com', password: 'test-pw-12345' }, overrideAccess: true })
    const client = await payload.create({
      collection: 'support-clients',
      data: { email: 'owner@example.com', password: 'test-pw-12345', firstName: 'O', lastName: 'W', company: 'Co' },
      overrideAccess: true,
    })
    const ticket = await payload.create({
      collection: 'tickets', data: { subject: 'Read me', client: client.id, tags: TICKET_TAGS.map((t) => t.value) }, overrideAccess: true,
    })
    const endpoint = payload.config.endpoints.find((e) => e.path === '/support/mark-read' && e.method === 'post')!
    const call = (user: object | null, ticketId: unknown) =>
      (endpoint.handler as (r: unknown) => Promise<Response>)({ payload, user, headers: new Headers(), json: async () => ({ ticketId }) })
    const staff = { ...agent, collection: 'users' }
    await new Promise((resolve) => setTimeout(resolve, 300))
    const before = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })

    expect((await call(null, ticket.id)).status).toBe(401)
    expect((await call({ ...client, collection: 'support-clients' }, ticket.id)).status).toBe(403)
    expect((await call(staff, { not: 'an id' })).status).toBe(400)
    expect((await call(staff, '1 OR 1')).status).toBe(400)
    expect((await call(staff, 999_999)).status).toBe(404)
    expect((await call(staff, ticket.id)).status).toBe(200)

    const broken = await (endpoint.handler as (r: unknown) => Promise<Response>)({
      payload, user: staff, headers: new Headers(), json: async () => { throw new SyntaxError('not JSON') },
    })
    expect(broken.status).toBe(400)

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const write = vi.spyOn(payload.db, 'updateOne').mockRejectedValueOnce(new Error('database down'))
    expect((await call(staff, ticket.id)).status).toBe(500)
    expect(logged).toHaveBeenCalledWith('[support/mark-read] Error:', expect.any(Error))
    write.mockRestore()
    logged.mockRestore()

    const after = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect(after.lastAdminReadAt).toBeTruthy()
    expect(after.updatedAt).toBe(before.updatedAt)
    expect(after.tags).toEqual(before.tags)
  }, 60_000)
})
