import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import type { Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { interceptAiRequests, saveAiSettings, type AiCall } from './aiHarness'
import { createChatbotEndpoint } from '../../endpoints/chatbot'
import { createImportConversationEndpoint } from '../../endpoints/import-conversation'
import { resolveSlugs } from '../../utils/slugs'

const slugs = resolveSlugs({ users: 'users' })
type Handler = (r: unknown) => Promise<Response>

/**
 * The chatbot and the conversation import must follow the provider and the model
 * chosen in the settings: an operator who picks `ollama` does so to keep ticket
 * content off third-party infrastructure.
 */
describe('AI provider and model from the settings', () => {
  let payload: Payload
  let calls: AiCall[]

  beforeAll(async () => {
    payload = await buildTestPayload()
    await payload.create({ collection: 'knowledge-base', data: {
      title: 'Password', slug: 'password', category: 'account', published: true,
      body: { root: { type: 'root', format: '', indent: 0, version: 1, direction: 'ltr', children: [
        { type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr', children: [
          { type: 'text', text: 'Use the reset link.', detail: 0, format: 0, mode: 'normal', style: '', version: 1 },
        ] },
      ] } },
    } as never, overrideAccess: true })
  }, 60_000)
  beforeEach(() => { calls = interceptAiRequests() })
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  const ask = () =>
    (createChatbotEndpoint(slugs).handler as Handler)({
      payload, headers: new Headers(), json: async () => ({ question: 'How do I reset my password?' }),
    }).then((r) => r.json())

  const importFreeText = () =>
    (createImportConversationEndpoint(slugs).handler as Handler)({
      payload, user: { id: 1, collection: 'users' }, headers: new Headers(),
      json: async () => ({ markdown: 'Some free text conversation', previewOnly: true }),
    })

  it('sends the chatbot and the import to the ollama gateway only', async () => {
    await saveAiSettings(payload, { ai: { provider: 'ollama', model: 'local-model' } })

    await ask()
    await importFreeText()

    expect(calls.map((c) => new URL(c.url).host)).toEqual(['ollama.test.invalid', 'ollama.test.invalid'])
    expect(calls.map((c) => c.model)).toEqual(['local-model', 'local-model'])
  })

  it('uses the configured model with anthropic', async () => {
    await saveAiSettings(payload, { ai: { provider: 'anthropic', model: 'chosen-model' } })

    await ask()
    await importFreeText()

    expect(calls.map((c) => c.model)).toEqual(['chosen-model', 'chosen-model'])
  })

  it('calls nobody for a provider that is not implemented', async () => {
    await saveAiSettings(payload, { ai: { provider: 'openai', model: 'chosen-model' } })

    expect(await ask()).toMatchObject({ answer: null, suggestion: 'create_ticket' })
    expect((await importFreeText()).status).toBe(422)
    expect(calls).toEqual([])
  })

  it('calls nobody once AI is switched off in the settings', async () => {
    await saveAiSettings(payload, { ai: { provider: 'anthropic' }, features: { ai: false } })

    const errors = vi.spyOn(console, 'error')
    expect(await ask()).toMatchObject({ answer: null, suggestion: 'create_ticket' })
    await importFreeText()
    expect(calls).toEqual([])
    // Switched off is a setting, not a failure: nothing is attempted, so nothing is logged.
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })
})
