import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { interceptAiRequests, saveAiSettings } from './aiHarness'

/** When no AI call may be made, the staff endpoints say why instead of "Internal server error". */
describe('AI endpoints when AI cannot be used', () => {
  let payload: Payload
  let user: Record<string, unknown>
  let clientId: number | string
  let ticketId: number | string
  const synthesis = vi.fn(async () => ({ summary: 's', generatedAt: '', status: 'done' }))
  const title = vi.fn(async () => 'A title')

  beforeAll(async () => {
    payload = await buildTestPayload({ capabilities: { aiSummaries: { generate: synthesis }, aiTitles: { generate: title } } })
    const admin = await payload.create({ collection: 'users', data: { email: 'refusal@example.com', password: 'test-pw-12345' }, overrideAccess: true })
    user = { ...admin, collection: 'users' }
    clientId = (await payload.create({
      collection: 'support-clients',
      data: { email: 'refusal-client@example.com', password: 'test-pw-12345', firstName: 'R', lastName: 'C', company: 'Co' },
      overrideAccess: true,
    })).id
    // Without a ticket, client intelligence answers without calling AI at all.
    ticketId = (await payload.create({ collection: 'tickets', data: { subject: 'Refusal', client: clientId as number }, overrideAccess: true })).id
  }, 60_000)
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  const post = async (path: string, body: object, query = '') => {
    const endpoint = payload.config.endpoints.find((e) => e.path === path && e.method === 'post')!
    const res = await (endpoint.handler as (r: unknown) => Promise<Response>)({
      payload, user, headers: new Headers(), json: async () => body, url: `http://localhost/api${path}${query}`,
    })
    return [res.status, ((await res.json()) as { error?: string }).error]
  }
  const askBoth = async () => [
    await post('/support/ai', { action: 'rewrite', text: 'bonjour' }),
    await post('/support/client-intelligence', { clientId }),
  ]

  it.each([
    ['the setting switches AI off', { features: { ai: false } }, 403, 'AI features are disabled'],
    ['the provider is not implemented', { features: { ai: true }, ai: { provider: 'openai' } }, 500, "AI provider 'openai' is not implemented"],
  ])('answers with the reason when %s', async (_label, settings, status, error) => {
    const calls = interceptAiRequests()
    await saveAiSettings(payload, settings)

    expect(await askBoth()).toEqual([[status, error], [status, error]])
    expect(await post('/support/ai-agent', { ticketId })).toEqual([status, error])
    expect(calls).toEqual([])
    // A refusal is not a decision: no note on the ticket, no escalation.
    const where = { ticket: { equals: ticketId } }
    expect((await payload.count({ collection: 'ticket-messages', where, overrideAccess: true })).totalDocs).toBe(0)
    expect((await payload.findByID({ collection: 'tickets', id: ticketId, overrideAccess: true })).status).toBe('open')
  })

  it('calls no host generator while the setting switches AI off', async () => {
    await saveAiSettings(payload, { features: { ai: false } })
    // Let the title hook of the ticket created at start-up run first.
    await new Promise((resolve) => setTimeout(resolve, 300))
    title.mockClear()

    const created = await payload.create({ collection: 'tickets', data: { subject: 'Quiet', client: clientId as number }, overrideAccess: true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const refused = [403, 'AI features are disabled']
    for (const path of ['/support/ticket-synthesis', '/support/ticket-title', '/support/generate-missing-titles']) {
      expect(await post(path, {}, `?ticketId=${created.id}&force=true`)).toEqual(refused)
    }

    expect(title).not.toHaveBeenCalled()
    expect(synthesis).not.toHaveBeenCalled()
  })
})
