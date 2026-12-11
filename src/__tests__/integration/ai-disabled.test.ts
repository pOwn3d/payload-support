import { describe, it, expect, afterEach, vi } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { interceptAiRequests } from './aiHarness'
import { generateTicketSynthesis } from '../../utils/generateTicketSynthesis'
import { resolveSlugs } from '../../utils/slugs'

/** `supportPlugin({ features: { ai: false } })` must send nothing to an AI provider. */
describe('features.ai: false', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  const hostGenerator = vi.fn(async () => ({ summary: '', generatedAt: '', status: 'done' as const }))
  const titleGenerator = vi.fn(async () => 'A title')
  const boot = () => buildTestPayload({
    features: { ai: false },
    capabilities: { aiSummaries: { generate: hostGenerator }, aiTitles: { generate: titleGenerator } },
  })

  it('writes no synthesis when a ticket is resolved', async () => {
    const payload = await boot()
    const calls = interceptAiRequests()
    const client = await payload.create({
      collection: 'support-clients',
      data: { email: 'no-ai@example.com', password: 'test-pw-12345', firstName: 'No', lastName: 'Ai', company: 'Co' },
      overrideAccess: true,
    })
    const ticket = await payload.create({ collection: 'tickets', data: { subject: 'No AI', client: client.id }, overrideAccess: true })
    await payload.create({ collection: 'ticket-messages', data: { ticket: ticket.id, body: 'hello', authorType: 'client' }, overrideAccess: true })

    await payload.update({ collection: 'tickets', id: ticket.id, data: { status: 'resolved' }, overrideAccess: true })
    // The synthesis is fired with setImmediate, then talks to the database.
    await new Promise((resolve) => setTimeout(resolve, 500))
    const direct = await generateTicketSynthesis({ payload, slugs: resolveSlugs({ users: 'users' }), ticketId: ticket.id })

    expect(calls).toEqual([])
    expect(hostGenerator).not.toHaveBeenCalled()
    expect(direct.status).toBe('skipped')
  }, 60_000)

  it('calls no host generator, on creation or on demand', async () => {
    const payload = await boot()
    const admin = await payload.create({ collection: 'users', data: { email: 'host-ai@example.com', password: 'test-pw-12345' }, overrideAccess: true })
    const client = await payload.create({
      collection: 'support-clients',
      data: { email: 'host-ai-client@example.com', password: 'test-pw-12345', firstName: 'H', lastName: 'A', company: 'Co' },
      overrideAccess: true,
    })
    const ticket = await payload.create({ collection: 'tickets', data: { subject: 'Titles', client: client.id }, overrideAccess: true })
    await new Promise((resolve) => setTimeout(resolve, 300))

    const statuses = []
    for (const path of ['/support/ticket-title', '/support/generate-missing-titles']) {
      const endpoint = payload.config.endpoints.find((e) => e.path === path && e.method === 'post')!
      const res = await (endpoint.handler as (r: unknown) => Promise<Response>)({
        payload, user: { ...admin, collection: 'users' }, headers: new Headers(), url: `http://localhost/api${path}?ticketId=${ticket.id}&force=true`,
      })
      statuses.push(res.status)
    }

    expect(statuses).toEqual([403, 403])
    expect(titleGenerator).not.toHaveBeenCalled()
    expect(hostGenerator).not.toHaveBeenCalled()
  }, 60_000)
})
