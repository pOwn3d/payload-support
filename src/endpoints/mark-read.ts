import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'

/**
 * POST /api/support/mark-read — `{ ticketId }`
 * Staff opened a ticket. A read is not a change: writing it through the REST API
 * moved `updatedAt`, which lights the client's unread badge and postpones the
 * auto-close. `updatedAt: null` tells the database adapter to leave it alone.
 */
export function createMarkReadEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/mark-read',
    method: 'post',
    handler: async (req) => {
      try {
        requireAdmin(req, slugs)
        const body = (await req.json!().catch(() => null)) as { ticketId?: unknown } | null
        const ticketId = body?.ticketId
        if ((typeof ticketId !== 'string' && typeof ticketId !== 'number') || !/^[\w-]{1,64}$/.test(String(ticketId))) {
          return Response.json({ error: 'ticketId required' }, { status: 400 })
        }

        // Through the access rules of the caller (team scoping included).
        const found = await req.payload.find({
          collection: slugs.tickets as never,
          where: { id: { equals: ticketId } },
          limit: 1,
          depth: 0,
          overrideAccess: false,
          user: req.user,
        })
        const ticket = found.docs[0] as { id: number | string } | undefined
        if (!ticket) return Response.json({ error: 'Ticket not found' }, { status: 404 })

        await req.payload.db.updateOne({
          collection: slugs.tickets as never,
          id: ticket.id,
          data: { lastAdminReadAt: new Date().toISOString(), updatedAt: null },
          returning: false,
        })
        return Response.json({ ok: true })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[support/mark-read] Error:', error)
        return Response.json({ error: 'Internal server error' }, { status: 500 })
      }
    },
  }
}
