import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { dbFindByID, dbUpdate, dbDelete } from '../utils/db'
import { FIXED_SLUGS } from '../utils/slugs'
import { findAll, relink } from '../utils/relink'
import { inTransaction } from '../utils/atomic'
import { usesSupportAttachments } from '../utils/attachments'

/**
 * POST /api/support/merge-clients
 * Merge client B (source) into client A (target). Admin-only.
 */
export function createMergeClientsEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/merge-clients',
    method: 'post',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireAdmin(req, slugs)

        const { sourceId, targetId } = await req.json!()

        if (!sourceId || !targetId || sourceId === targetId) {
          return Response.json({ error: 'sourceId and targetId are required and must be different' }, { status: 400 })
        }

        const [source, target] = await Promise.all([
          dbFindByID(payload, slugs.supportClients, { id: sourceId, depth: 0, overrideAccess: true }),
          dbFindByID(payload, slugs.supportClients, { id: targetId, depth: 0, overrideAccess: true }),
        ]) as [any, any]

        if (!source || !target) {
          return Response.json({ error: 'Source or target client not found' }, { status: 404 })
        }

        // Compared again on the stored ids: `1` and `"1"` name the same client,
        // which would otherwise be deleted.
        if (String(source.id) === String(target.id)) {
          return Response.json({ error: 'sourceId and targetId are required and must be different' }, { status: 400 })
        }

        const results = await inTransaction(req, async (check) => {
          const move = (slug: string, field = 'client') =>
            relink(req, check, slug, field, source.id, target.id)

          const moved = {
            tickets: await move(slugs.tickets),
            ticketMessages: await move(slugs.ticketMessages, 'authorClient'),
            chatMessages: await move(slugs.chatMessages),
            pendingEmails: await move(slugs.pendingEmails),
            satisfactionSurveys: await move(slugs.satisfactionSurveys),
            ticketFeedback: await move(FIXED_SLUGS.ticketFeedback),
            notifications: await move(slugs.notificationQueue),
            collaborators: 0,
          }

          // Files the source uploaded: it reads them by this link. Direct: the upload stays as it is.
          if (usesSupportAttachments(slugs)) {
            await relink(req, check, slugs.attachments, 'client', source.id, target.id, { direct: true })
          }

          // Tickets shared with the source: one row per ticket for the target.
          for (const row of await findAll(req, FIXED_SLUGS.ticketCollaborators, { client: { equals: source.id } })) {
            const held = await findAll(req, FIXED_SLUGS.ticketCollaborators, {
              and: [{ ticket: { equals: row.ticket } }, { client: { equals: target.id } }],
            })
            if (held.length > 0) {
              await dbDelete(payload, FIXED_SLUGS.ticketCollaborators, { id: row.id, overrideAccess: true, req })
            } else {
              // Through the adapter: a row whose inviter was removed fails validation.
              await payload.db.updateOne({
                collection: FIXED_SLUGS.ticketCollaborators as never,
                id: row.id,
                data: { client: target.id, email: target.email },
                req,
              })
              moved.collaborators++
            }
            check()
          }
          // Invitations the source sent.
          await relink(
            req,
            check,
            FIXED_SLUGS.ticketCollaborators,
            'invitedBy',
            { relationTo: slugs.supportClients, value: source.id },
            { relationTo: slugs.supportClients, value: target.id },
          )

          // AI digests are derived from the history: drop the source's, expire
          // the target's so it is rebuilt with the merged tickets.
          for (const [clientId, drop] of [[source.id, true], [target.id, false]] as const) {
            for (const row of await findAll(req, FIXED_SLUGS.clientSummaries, { client: { equals: clientId } })) {
              if (drop) {
                await dbDelete(payload, FIXED_SLUGS.clientSummaries, { id: row.id, overrideAccess: true, req })
              } else {
                await dbUpdate(payload, FIXED_SLUGS.clientSummaries, {
                  id: row.id,
                  data: { generatedAt: new Date(0).toISOString() },
                  overrideAccess: true,
                  req,
                })
              }
              check()
            }
          }

          // The source goes last, once nothing points at it any more.
          await dbDelete(payload, slugs.supportClients, { id: source.id, overrideAccess: true, req })

          return moved
        })

        const sourceLabel = `${source.firstName} ${source.lastName} (${source.email})`
        const targetLabel = `${target.firstName} ${target.lastName} (${target.email})`

        return Response.json({
          success: true,
          message: `Client "${sourceLabel}" fusionné dans "${targetLabel}"`,
          merged: results,
          deletedClientId: sourceId,
          targetClientId: targetId,
        })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[merge-clients] Error:', error)
        return Response.json({ error: 'Internal server error' }, { status: 500 })
      }
    },
  }
}
