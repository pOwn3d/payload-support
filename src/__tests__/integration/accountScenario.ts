import { handleEndpoints, type Payload } from 'payload'
import { describe, it, expect, beforeAll } from 'vitest'

export const PW = 'test-pw-12345'

export interface RestResult {
  status: number
  body: Record<string, any>
  cookies: string[]
}

export async function rest(
  payload: Payload,
  method: string,
  path: string,
  options: { token?: string; cookie?: string; body?: unknown } = {},
): Promise<RestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options.token) headers.Authorization = `JWT ${options.token}`
  if (options.cookie) headers.Cookie = options.cookie
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost:3000/api${path}`, {
      method,
      headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    }),
  })
  const body = (await response.json().catch(() => ({ notJson: response.status }))) as Record<string, any>
  return { status: response.status, body, cookies: response.headers.getSetCookie() }
}

export async function tokenFor(payload: Payload, collection: string, email: string): Promise<string> {
  const result = await payload.login({ collection: collection as 'users', data: { email, password: PW } })
  return result.token as string
}

export const clientData = (email: string) => ({
  email,
  password: PW,
  firstName: 'Test',
  lastName: 'Client',
  company: 'Co',
})

const REFUSED = [401, 403]

/** Account permissions expected whatever rules the host put on its `users` collection. */
export function describeAccountPermissions(label: string, boot: () => Promise<Payload>): void {
  describe(`account permissions, ${label}`, () => {
    let payload: Payload
    let agentId: number | string
    let agent: string
    let client: string

    const countAgents = async () => (await payload.count({ collection: 'users', overrideAccess: true })).totalDocs

    beforeAll(async () => {
      payload = await boot()
      const created = await payload.create({ collection: 'users', data: { email: 'agent@example.com', password: PW }, overrideAccess: true })
      agentId = created.id
      await payload.create({ collection: 'support-clients', data: clientData('portal@example.com'), overrideAccess: true })
      agent = await tokenFor(payload, 'users', 'agent@example.com')
      client = await tokenFor(payload, 'support-clients', 'portal@example.com')
    }, 90_000)

    it.each(['portal client', 'visitor'])('a %s cannot create, change, delete or unlock a staff account', async (who) => {
      const token = who === 'visitor' ? undefined : client
      const before = await countAgents()
      const create = await rest(payload, 'POST', '/users', { token, body: { email: `new-${who.length}@example.com`, password: PW } })
      const update = await rest(payload, 'PATCH', `/users/${agentId}`, { token, body: { password: 'another-pw-12345' } })
      const bulk = await rest(payload, 'PATCH', `/users?where[id][equals]=${agentId}`, { token, body: { password: 'another-pw-12345' } })
      const unlock = await rest(payload, 'POST', '/users/unlock', { token, body: { email: 'agent@example.com' } })
      const remove = await rest(payload, 'DELETE', `/users/${agentId}`, { token })

      for (const result of [create, update, bulk, unlock, remove]) expect(REFUSED).toContain(result.status)
      expect(await countAgents()).toBe(before)
      await expect(tokenFor(payload, 'users', 'agent@example.com')).resolves.toBeTruthy()
    }, 60_000)

    it('a portal client cannot read staff accounts', async () => {
      const list = await rest(payload, 'GET', '/users', { token: client })
      expect(REFUSED).toContain(list.status)
    })

    it('a staff member keeps full rights on staff accounts', async () => {
      const create = await rest(payload, 'POST', '/users', { token: agent, body: { email: 'second@example.com', password: PW } })
      expect(create.status).toBe(201)
      const id = create.body.doc.id
      expect((await rest(payload, 'GET', '/users', { token: agent })).status).toBe(200)
      expect((await rest(payload, 'PATCH', `/users/${id}`, { token: agent, body: { password: PW } })).status).toBe(200)
      expect((await rest(payload, 'POST', '/users/unlock', { token: agent, body: { email: 'second@example.com' } })).status).toBe(200)
      expect((await rest(payload, 'DELETE', `/users/${id}`, { token: agent })).status).toBe(200)
    }, 60_000)

    it('only staff can unlock a portal account', async () => {
      const body = { email: 'portal@example.com' }
      expect(REFUSED).toContain((await rest(payload, 'POST', '/support-clients/unlock', { token: client, body })).status)
      expect(REFUSED).toContain((await rest(payload, 'POST', '/support-clients/unlock', { body })).status)
      expect((await rest(payload, 'POST', '/support-clients/unlock', { token: agent, body })).status).toBe(200)
    })
  })
}
