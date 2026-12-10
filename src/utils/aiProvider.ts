import { APIError, type Payload } from 'payload'
import type { SupportSettings } from './readSettings'

/** Set to `false` on `config.custom` by `supportPlugin({ features: { ai: false } })`. */
export const SUPPORT_AI_CONFIG_KEY = 'supportAi'

/** No AI call can be made. Its message is meant for the staff member who asked. */
export class AiUnavailableError extends APIError {}

export function aiUnavailableResponse(error: unknown): Response | null {
  if (!(error instanceof AiUnavailableError)) return null
  return Response.json({ error: error.message }, { status: error.status })
}

const aiDisabled = () => new AiUnavailableError('AI features are disabled', 403)

export const aiDisabledResponse = (): Response => aiUnavailableResponse(aiDisabled())!

/** AI is off when either the plugin option or the admin setting switches it off. */
export function isAiEnabled(payload: Payload, settings: SupportSettings): boolean {
  return payload.config?.custom?.[SUPPORT_AI_CONFIG_KEY] !== false && settings.features.ai !== false
}

/** Whether a call can be made at all — for the paths that have an answer without AI. */
export function isAiConfigured(payload: Payload, settings: SupportSettings): boolean {
  if (!isAiEnabled(payload, settings)) return false
  if (settings.ai.provider === 'ollama') return Boolean(process.env.OLLAMA_API_URL)
  return settings.ai.provider === 'anthropic' && Boolean(process.env.ANTHROPIC_API_KEY)
}

/**
 * The ONE place that loads the AI SDK, for the configured provider.
 *
 * `import()` with a literal specifier on purpose: `require()` does not exist in the
 * published ESM bundle, and a computed specifier cannot be followed by a host's
 * bundler. The `try` keeps the SDK optional for hosts that do not install it.
 */
export async function createAiClient(payload: Payload, settings: SupportSettings) {
  if (!isAiEnabled(payload, settings)) throw aiDisabled()
  const { provider } = settings.ai
  // Never fall back to another provider: ticket content would go somewhere nobody chose.
  if (provider !== 'anthropic' && provider !== 'ollama') {
    throw new AiUnavailableError(`AI provider '${provider}' is not implemented`, 500)
  }
  const options = provider === 'ollama'
    ? { apiKey: 'ollama', baseURL: resolveOllamaBaseUrl() }
    : { apiKey: process.env.ANTHROPIC_API_KEY }
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    return new Anthropic(options)
  } catch (err) {
    throw new APIError(`Cannot load '@anthropic-ai/sdk' — install it in your application (${String(err)})`, 500)
  }
}

/**
 * Resolve the base URL of the OpenAI-compatible gateway used by the `ollama`
 * provider.
 *
 * There is deliberately NO default here. An integrator who selects `ollama` does
 * so precisely to keep ticket content off third-party infrastructure; a silent
 * fallback to any hosted endpoint would ship the whole conversation — subject,
 * message bodies, client name and company — to a server the operator never chose,
 * and would do so invisibly because the AI answer still comes back normally.
 *
 * Fail loudly instead: a missing `OLLAMA_API_URL` is a configuration error.
 */
export function resolveOllamaBaseUrl(): string {
  const baseURL = process.env.OLLAMA_API_URL
  if (!baseURL) {
    throw new APIError("provider 'ollama' requires OLLAMA_API_URL", 500)
  }
  return baseURL
}
