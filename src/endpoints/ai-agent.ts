import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { runAiAgent } from '../utils/aiAgent'
import { principalRateKey, RateLimiter, type RateLimitStore } from '../utils/rateLimiter'
import { agentCanSeeTicket } from '../utils/teamAccess'
import { aiUnavailableResponse } from '../utils/aiProvider'

/**
 * POST /api/support/ai-agent   body: { ticketId, confidenceThreshold? }
 *
 * Runs the autonomous AI agent on a ticket: it either posts a KB-grounded answer
 * (when confident) or escalates to a human with an internal note. Admin-only.
 */
export function createAiAgentEndpoint(slugs: CollectionSlugs, store?: RateLimitStore): Endpoint {
  const limiter = new RateLimiter(60_000, 10, store, 'ai-agent')
  return {
    path: '/support/ai-agent',
    method: 'post',
    handler: async (req) => {
      try {
        requireAdmin(req, slugs)
        if (await limiter.check(principalRateKey(req.user), req)) {
          return Response.json({ error: 'Rate limit exceeded' }, { status: 429 })
        }
        let body: { ticketId?: number | string; confidenceThreshold?: number } = {}
        try { body = (await req.json!()) as typeof body } catch { /* no body */ }
        if (!body.ticketId) {
          return Response.json({ error: 'ticketId requis.' }, { status: 400 })
        }
        if (!(await agentCanSeeTicket(req, slugs, body.ticketId))) {
          return Response.json({ error: 'Ticket introuvable.' }, { status: 404 })
        }
        const result = await runAiAgent(req.payload, slugs, body.ticketId, {
          confidenceThreshold: body.confidenceThreshold,
        })
        return Response.json({ ok: true, ...result })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        const unavailable = aiUnavailableResponse(error)
        if (unavailable) return unavailable
        console.error('[ai-agent] Error:', error)
        return Response.json({ error: 'Erreur interne' }, { status: 500 })
      }
    },
  }
}
