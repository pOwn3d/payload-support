import { describe, it, expect, afterEach, vi } from 'vitest'
import type { Payload } from 'payload'
import { createAiClient, resolveOllamaBaseUrl } from '../utils/aiProvider'
import { DEFAULT_SETTINGS } from '../utils/readSettings'

const ORIGINAL = process.env.OLLAMA_API_URL

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.OLLAMA_API_URL
  else process.env.OLLAMA_API_URL = ORIGINAL
})

/**
 * Non-regression: the `ollama` provider used to silently fall back to a hosted
 * third-party gateway when OLLAMA_API_URL was unset, exfiltrating whole ticket
 * conversations to a host the operator never configured. It must now fail.
 */
describe('resolveOllamaBaseUrl', () => {
  it('throws when OLLAMA_API_URL is not set — no implicit third-party host', () => {
    delete process.env.OLLAMA_API_URL
    expect(() => resolveOllamaBaseUrl()).toThrowError(/OLLAMA_API_URL/)
  })

  it('throws on an empty value rather than defaulting', () => {
    process.env.OLLAMA_API_URL = ''
    expect(() => resolveOllamaBaseUrl()).toThrowError(/OLLAMA_API_URL/)
  })

  it('returns the configured URL verbatim', () => {
    process.env.OLLAMA_API_URL = 'http://127.0.0.1:11434/v1'
    expect(resolveOllamaBaseUrl()).toBe('http://127.0.0.1:11434/v1')
  })
})

describe('createAiClient', () => {
  afterEach(() => vi.doUnmock('@anthropic-ai/sdk'))

  const payload = { config: {} } as unknown as Payload

  it.each(['openai', 'custom', 'gemini'])('refuses %s instead of falling back to another provider', async (provider) => {
    await expect(createAiClient(payload, { ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, provider } }))
      .rejects.toThrow(/not implemented/)
  })

  it('refuses to build a client once AI is switched off', async () => {
    await expect(createAiClient(payload, { ...DEFAULT_SETTINGS, features: { ...DEFAULT_SETTINGS.features, ai: false } }))
      .rejects.toThrow(/disabled/)
  })

  it('says which package to install when the SDK cannot be loaded', async () => {
    vi.doMock('@anthropic-ai/sdk', () => { throw new Error('Cannot find module') })

    await expect(createAiClient({ config: {} } as unknown as Payload, DEFAULT_SETTINGS))
      .rejects.toThrow(/install it in your application/)
  })
})
