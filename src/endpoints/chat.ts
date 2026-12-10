import type { Endpoint } from 'payload'
import type { Where } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import crypto from 'crypto'
import { principalRateKey, RateLimiter, type RateLimitStore } from '../utils/rateLimiter'
import { requireClient, handleAuthError } from '../utils/auth'
import { dbFind, dbCreate } from '../utils/db'
import { toClientChatMessage } from '../utils/chatView'


/**
 * GET /api/support/chat?session=xxx&after=timestamp
 * Fetch chat messages for a session (polling). Client-only.
 */
export function createChatGetEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/chat',
    method: 'get',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireClient(req, slugs)

        const url = new URL(req.url!)
        const session = url.searchParams.get('session')
        const after = url.searchParams.get('after')

        if (!session) {
          return Response.json({ error: 'Session requise' }, { status: 400 })
        }

        const where: Where = {
          session: { equals: session },
          client: { equals: req.user.id },
        }

        if (after) {
          where.createdAt = { greater_than: after }
        }

        const messages = await dbFind(payload, slugs.chatMessages, {
          where,
          sort: 'createdAt',
          limit: 100,
          depth: 1,
          overrideAccess: true,
        })

        return new Response(JSON.stringify({ messages: messages.docs.map(toClientChatMessage), session }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, max-age=300, stale-while-revalidate=600',
          },
        })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[support/chat] GET Error:', error)
        return Response.json({ error: 'Erreur interne du serveur' }, { status: 500 })
      }
    },
  }
}

/**
 * POST /api/support/chat
 * Send a message or start a new chat session. Client-only.
 */
export function createChatPostEndpoint(slugs: CollectionSlugs, store?: RateLimitStore): Endpoint {
  const chatSessionLimiter = new RateLimiter(3_600_000, 5, store, 'chat:session')
  const chatMessageLimiter = new RateLimiter(60_000, 15, store, 'chat:message')
  return {
    path: '/support/chat',
    method: 'post',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireClient(req, slugs)

        let body: { action?: string; session?: string; message?: string }
        try {
          body = await req.json!()
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
        }
        const { action, session, message } = body
        const userId = String(req.user.id)
        // Collection-qualified: agent #7 and support-client #7 must not share a budget.
        const rateKey = principalRateKey(req.user)

        // Start a new session
        if (action === 'start') {
          if (await chatSessionLimiter.check(rateKey, req)) {
            return Response.json({ error: 'Trop de sessions créées. Réessayez plus tard.' }, { status: 429 })
          }

          const sessionId = `chat_${crypto.randomBytes(16).toString('hex')}`

          const systemMsg = await dbCreate(payload, slugs.chatMessages, {
            data: {
              session: sessionId,
              client: req.user.id,
              senderType: 'system',
              message: 'Chat démarré. Un agent vous répondra sous peu.',
              status: 'active',
            },
            overrideAccess: true,
          })

          return Response.json({ session: sessionId, messages: [toClientChatMessage(systemMsg)] })
        }

        // Send a message
        if (action === 'send' && session && message) {
          if (await chatMessageLimiter.check(rateKey, req)) {
            return Response.json({ error: 'Trop de messages. Attendez un moment.' }, { status: 429 })
          }

          const trimmedMessage = String(message).trim()
          if (!trimmedMessage || trimmedMessage.length > 2000) {
            return Response.json({ error: 'Message invalide (1-2000 caractères).' }, { status: 400 })
          }

          // Verify session belongs to user
          const existing = await dbFind(payload, slugs.chatMessages, {
            where: { session: { equals: session }, client: { equals: req.user.id } },
            limit: 1,
            overrideAccess: true,
          })

          if (existing.docs.length === 0) {
            return Response.json({ error: 'Session invalide' }, { status: 403 })
          }

          const newMsg = await dbCreate(payload, slugs.chatMessages, {
            data: {
              session,
              client: req.user.id,
              senderType: 'client',
              message: trimmedMessage,
              status: 'active',
            },
            overrideAccess: true,
          })

          return Response.json({ message: toClientChatMessage(newMsg) })
        }

        // Close session
        if (action === 'close' && session) {
          const existing = await dbFind(payload, slugs.chatMessages, {
            where: { session: { equals: session }, client: { equals: req.user.id } },
            limit: 1,
            overrideAccess: true,
          })

          if (existing.docs.length === 0) {
            return Response.json({ error: 'Session invalide' }, { status: 403 })
          }

          await dbCreate(payload, slugs.chatMessages, {
            data: {
              session,
              client: req.user.id,
              senderType: 'system',
              message: 'Chat terminé par le client.',
              status: 'closed',
            },
            overrideAccess: true,
          })

          return Response.json({ closed: true })
        }

        return Response.json({ error: 'Action invalide' }, { status: 400 })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[support/chat] POST Error:', error)
        return Response.json({ error: 'Erreur interne du serveur' }, { status: 500 })
      }
    },
  }
}
