import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { dbCount, dbFindByID, dbUpdate, dbDelete } from '../utils/db'
import { agentCanSeeTicket } from '../utils/teamAccess'
import { FIXED_SLUGS } from '../utils/slugs'
import { findAll, isRegistered, relink, relinkDisabled } from '../utils/relink'
import { inTransaction } from '../utils/atomic'
import { usesSupportAttachments } from '../utils/attachments'

/**
 * POST /api/support/merge-tickets
 * Merge source ticket into target ticket. Admin-only.
 */
export function createMergeTicketsEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/merge-tickets',
    method: 'post',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireAdmin(req, slugs)

        const { sourceTicketId, targetTicketId } = await req.json!()

        if (!sourceTicketId || !targetTicketId) {
          return Response.json({ error: 'sourceTicketId et targetTicketId requis' }, { status: 400 })
        }

        if (sourceTicketId === targetTicketId) {
          return Response.json({ error: 'Impossible de fusionner un ticket avec lui-même' }, { status: 400 })
        }

        const visible = await Promise.all(
          [sourceTicketId, targetTicketId].map((id) => agentCanSeeTicket(req, slugs, id)),
        )
        if (!visible[0]) return Response.json({ error: 'Ticket source introuvable' }, { status: 404 })
        if (!visible[1]) return Response.json({ error: 'Ticket cible introuvable' }, { status: 404 })

        const [source, target] = await Promise.all([
          dbFindByID(payload, slugs.tickets, { id: sourceTicketId, depth: 0, overrideAccess: true }),
          dbFindByID(payload, slugs.tickets, { id: targetTicketId, depth: 0, overrideAccess: true }),
        ])

        if (!source) return Response.json({ error: 'Ticket source introuvable' }, { status: 404 })
        if (!target) return Response.json({ error: 'Ticket cible introuvable' }, { status: 404 })

        // Compared again on the stored ids: two spellings can name the same ticket.
        if (String(source.id) === String(target.id)) {
          return Response.json({ error: 'Impossible de fusionner un ticket avec lui-même' }, { status: 400 })
        }

        const sourceClient = typeof source.client === 'object' ? (source.client as any).id : source.client
        const targetClient = typeof target.client === 'object' ? (target.client as any).id : target.client

        if (sourceClient !== targetClient) {
          return Response.json({ error: 'Les deux tickets doivent appartenir au même client' }, { status: 400 })
        }

        // A ticket holds one rating and one survey: moving a second one is
        // impossible, and dropping it with the source would lose it.
        for (const [slug, label, removal] of [
          [FIXED_SLUGS.ticketFeedback, 'un avis', "Supprimez l'un des deux avant de fusionner."],
          [
            slugs.satisfactionSurveys,
            'une enquête de satisfaction',
            `Supprimez l'une des deux avant de fusionner, par l'API (collection ${slugs.satisfactionSurveys}, masquée dans l'administration).`,
          ],
        ]) {
          if (!isRegistered(req, slug)) continue
          const [onSource, onTarget] = await Promise.all(
            [source.id, target.id].map((id) =>
              dbCount(payload, slug, { where: { ticket: { equals: id } }, overrideAccess: true }),
            ),
          )
          if (onSource.totalDocs > 0 && onTarget.totalDocs > 0) {
            return Response.json(
              { error: `Les deux tickets ont déjà ${label}. ${removal}` },
              { status: 409 },
            )
          }
        }

        const sourceNumber = (source as any).ticketNumber || `#${source.id}`

        const moved = await inTransaction(req, async (check) => {
          const move = async (slug: string, field = 'ticket', options?: { direct?: boolean }) => {
            if (isRegistered(req, slug)) return relink(req, check, slug, field, source.id, target.id, options)
            // Its feature was turned off: the rows may still be in the database.
            const left = await relinkDisabled(req, slug, field, source.id, target.id)
            check()
            return left
          }

          // Through the collection: its rollup takes each entry off the source
          // total and adds it to the target's, so both stay right at every step.
          const timeEntries = await move(slugs.timeEntries)
          await move(FIXED_SLUGS.ticketFeedback)
          await move(slugs.satisfactionSurveys)
          await move(slugs.ticketActivityLog)
          await move(slugs.notificationQueue)
          await move(slugs.chatMessages)
          await move(slugs.pendingEmails, 'processedTicket')
          // Team scoping reads the ticket of a file. Direct: only the link moves, not the upload.
          if (usesSupportAttachments(slugs)) await move(slugs.attachments, 'ticket', { direct: true })
          // The draft guard puts the ticket back on any write made by an agent.
          await move(slugs.replyDrafts, 'ticket', { direct: true })

          // Collaborators: one row per guest on the target.
          const guests = new Set(
            (await findAll(req, FIXED_SLUGS.ticketCollaborators, { ticket: { equals: target.id } }))
              .map((row) => String(row.client)),
          )
          for (const row of await findAll(req, FIXED_SLUGS.ticketCollaborators, { ticket: { equals: source.id } })) {
            if (!guests.has(String(row.client))) {
              guests.add(String(row.client))
              continue
            }
            await dbDelete(payload, FIXED_SLUGS.ticketCollaborators, { id: row.id, overrideAccess: true, req })
            check()
          }
          // Direct: a row whose inviter was removed fails validation.
          await move(FIXED_SLUGS.ticketCollaborators, 'ticket', { direct: true })

          // Links held by tickets, which the delete would silently clear.
          // Written through the adapter: an unrelated old value on a linked ticket
          // must not make the update, and so the merge, fail.
          type TicketId = number | string
          const relatedOf = (ticket: any): TicketId[] => ticket.relatedTickets ?? []
          const outsideMerge = (id: TicketId) => String(id) !== String(source.id) && String(id) !== String(target.id)
          const setRelated = async (id: TicketId, relatedTickets: TicketId[]) => {
            await payload.db.updateOne({ collection: slugs.tickets as never, id, data: { relatedTickets }, req })
            check()
          }
          for (const ticket of await findAll(req, slugs.tickets, { relatedTickets: { equals: source.id } })) {
            if (String(ticket.id) === String(target.id)) continue
            await setRelated(ticket.id, [...relatedOf(ticket).filter(outsideMerge), target.id])
          }
          const current = relatedOf(target)
          const next = [...new Set([...current, ...relatedOf(source)])].filter(outsideMerge)
          if (next.join() !== current.join()) await setRelated(target.id, next)

          for (const ticket of await findAll(req, slugs.tickets, { mergedInto: { equals: source.id } })) {
            const mergedInto = String(ticket.id) === String(target.id) ? null : target.id
            await payload.db.updateOne({ collection: slugs.tickets as never, id: ticket.id, data: { mergedInto }, req })
            check()
          }

          // The conversation moves last: without transactions, a failure above
          // leaves it whole on the source.
          const messages = await move(slugs.ticketMessages)

          // Internal trace on the target. Written straight to the adapter: it is
          // not a reply, so it must not stamp a first response or notify anyone.
          const now = new Date().toISOString()
          await payload.db.create({
            collection: slugs.ticketMessages as never,
            data: {
              ticket: target.id,
              body: `Messages fusionnés depuis ${sourceNumber} (${messages} messages, ${timeEntries} entrées de temps)`,
              authorType: 'admin',
              isInternal: true,
              skipNotification: true,
              createdAt: now,
              updatedAt: now,
            },
            req,
          })
          check()

          const setTotal = async (totalTimeMinutes: number) => {
            await dbUpdate(payload, slugs.tickets, { id: target.id, data: { totalTimeMinutes }, overrideAccess: true, req })
            check()
          }
          if (isRegistered(req, slugs.timeEntries)) {
            // The entries are the record. A stored total can be out of date, so
            // adding totals up could bill the same time twice.
            const entries = await findAll(req, slugs.timeEntries, { ticket: { equals: target.id } })
            await setTotal(entries.reduce((sum: number, e: any) => sum + (e.duration || 0), 0))
          } else {
            // Time tracking is off: the stored totals are all that is left.
            await setTotal(((source as any).totalTimeMinutes || 0) + ((target as any).totalTimeMinutes || 0))
            // Emptied at once: if the delete below fails without transactions,
            // running the merge again must not count this time twice.
            await payload.db.updateOne({
              collection: slugs.tickets as never,
              id: source.id,
              data: { totalTimeMinutes: 0 },
              req,
            })
            check()
          }

          // The source goes last, once nothing points at it any more.
          await dbDelete(payload, slugs.tickets, { id: source.id, overrideAccess: true, req })

          return { messages, timeEntries }
        })

        return Response.json({
          success: true,
          messagesMoved: moved.messages,
          timeEntriesMoved: moved.timeEntries,
          sourceTicket: sourceNumber,
          targetTicket: (target as any).ticketNumber || `#${target.id}`,
        })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[merge-tickets] Error:', error)
        return Response.json({ error: 'Erreur interne' }, { status: 500 })
      }
    },
  }
}
