import { vi } from 'vitest'
import type { Payload } from 'payload'
import { createSettingsPostEndpoint } from '../../endpoints/settings'
import { resolveSlugs } from '../../utils/slugs'

/**
 * The real AI SDK, with the network replaced: every outgoing request is recorded
 * and answered locally. Nothing reaches an AI provider.
 */
export type AiCall = { url: string; model: string }

export function interceptAiRequests(): AiCall[] {
  const calls: AiCall[] = []
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
  vi.stubEnv('ANTHROPIC_BASE_URL', '')
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '')
  vi.stubEnv('OLLAMA_API_URL', 'http://ollama.test.invalid')
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
    calls.push({ url: String(input), model: body.model ?? '' })
    return new Response(
      JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'A long enough answer from the stand-in.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })
  return calls
}

export async function saveAiSettings(payload: Payload, body: Record<string, unknown>): Promise<void> {
  const admin = (await payload.find({ collection: 'users', limit: 1, overrideAccess: true })).docs[0]
    ?? (await payload.create({ collection: 'users', data: { email: 'ai-admin@example.com', password: 'test-pw-12345' }, overrideAccess: true }))
  const handler = createSettingsPostEndpoint(resolveSlugs({ users: 'users' })).handler as (r: unknown) => Promise<Response>
  const res = await handler({ payload, user: { ...admin, collection: 'users' }, headers: new Headers(), json: async () => body })
  if (!res.ok) throw new Error(`settings not saved: ${res.status}`)
}
