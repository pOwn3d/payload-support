import type { Endpoint, Where } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { escapeHtml } from '../utils/emailTemplate'
import { readSupportSettings } from '../utils/readSettings'
import { dbFind, dbCreate, dbUpdate } from '../utils/db'
import { verifySecret } from '../utils/webhookSecurity'
import { isChannelAddress } from '../utils/channelRecipients'

/**
 * GET /api/support/auto-close
 * Auto-close inactive tickets. Protected by x-cron-secret header.
 *
 * Tickets of channel contacts are left alone: no reminder can reach them.
 */
export function createAutoCloseEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/auto-close',
    method: 'get',
    handler: async (req) => {
      const secret = req.headers.get('x-cron-secret')
      const expectedSecret = process.env.CRON_SECRET

      if (!verifySecret(secret, expectedSecret)) {
        return Response.json({ error: 'Non autorisé' }, { status: 401 })
      }

      try {
        const payload = req.payload
        const now = new Date()
        const baseUrl = process.env.NEXT_PUBLIC_SERVER_URL || ''
        const settings = await readSupportSettings(payload)

        if (!settings.autoClose.enabled) {
          return Response.json({ success: true, skipped: true, reason: 'auto-close disabled in settings' })
        }

        const url = new URL(req.url!)
        const totalDaysParam = url.searchParams.get('days')
        const totalDays = totalDaysParam ? parseInt(totalDaysParam, 10) : settings.autoClose.daysBeforeClose
        const REMIND_AFTER_DAYS = Math.max(1, totalDays - settings.autoClose.reminderDaysBefore)
        const CLOSE_AFTER_REMIND_DAYS = settings.autoClose.reminderDaysBefore

        const results = { reminded: 0, closed: 0, errors: 0 }

        // Excluded in the queries, not in the loops: these tickets stay waiting,
        // and would end up filling every batch.
        const candidates = await dbFind<{ id: number | string; email?: string }>(payload, slugs.supportClients, {
          where: { email: { like: '.channel' } },
          pagination: false,
          depth: 0,
          overrideAccess: true,
        })
        const unreachable = candidates.docs.filter((c) => isChannelAddress(c.email)).map((c) => c.id)
        const reachable: Where[] = unreachable.length > 0 ? [{ client: { not_in: unreachable } }] : []

        // Step 1: Find tickets needing a reminder
        const remindCutoff = new Date(now.getTime() - REMIND_AFTER_DAYS * 24 * 60 * 60 * 1000)

        const ticketsToRemind = await dbFind(payload, slugs.tickets, {
          where: {
            and: [
              { status: { equals: 'waiting_client' } },
              { autoCloseRemindedAt: { exists: false } },
              { updatedAt: { less_than: remindCutoff.toISOString() } },
              ...reachable,
            ],
          },
          limit: 50,
          depth: 1,
          overrideAccess: true,
        })

        for (const ticket of ticketsToRemind.docs) {
          try {
            const t = ticket as any
            const client = typeof t.client === 'object' ? t.client : null
            if (!client?.email) continue

            const ticketNumber = t.ticketNumber || 'TK-????'
            const subject = t.subject || 'Support'
            const portalUrl = `${baseUrl}/support/tickets/${t.id}`

            await payload.sendEmail({
              to: client.email,
              replyTo: settings.email.replyToAddress || process.env.SUPPORT_REPLY_TO || '',
              subject: `Rappel : [${ticketNumber}] ${subject} — En attente de votre réponse`,
              html: `<div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
                <p>Bonjour <strong>${escapeHtml(client.firstName || '')}</strong>,</p>
                <p>Votre ticket <strong>${escapeHtml(ticketNumber)}</strong> — <em>${escapeHtml(subject)}</em> — est en attente de votre réponse depuis ${REMIND_AFTER_DAYS} jours.</p>
                <p>Si le problème est résolu ou si vous n'avez plus besoin d'assistance, ce ticket sera automatiquement marqué comme résolu dans 2 jours.</p>
                <p><a href="${portalUrl}">Répondre au ticket</a></p>
              </div>`,
            })

            await dbUpdate(payload, slugs.tickets, {
              id: t.id,
              data: { autoCloseRemindedAt: now.toISOString() },
              overrideAccess: true,
            })

            results.reminded++
          } catch (err) {
            console.error(`[auto-close] Error reminding ticket ${(ticket as any).id}:`, err)
            results.errors++
          }
        }

        // Step 2: Close tickets that are due. Two independent paths:
        //  - day-based: reminded > CLOSE_AFTER_REMIND_DAYS ago and the client
        //    stayed silent (the legacy automatic flow).
        //  - explicit deadline: a manual reminder armed `autoCloseScheduledAt`
        //    (e.g. "close in 24h"). When the client replies, that field is
        //    cleared and the status flips to `open`, so a still-set deadline in
        //    the past means no reply was received.
        const closeCutoff = new Date(now.getTime() - CLOSE_AFTER_REMIND_DAYS * 24 * 60 * 60 * 1000)

        const ticketsToClose = await dbFind(payload, slugs.tickets, {
          where: {
            and: [
              { status: { equals: 'waiting_client' } },
              ...reachable,
              {
                or: [
                  {
                    and: [
                      { autoCloseRemindedAt: { less_than: closeCutoff.toISOString() } },
                      {
                        or: [
                          { lastClientMessageAt: { exists: false } },
                          { lastClientMessageAt: { less_than_equal: closeCutoff.toISOString() } },
                        ],
                      },
                    ],
                  },
                  { autoCloseScheduledAt: { less_than_equal: now.toISOString() } },
                ],
              },
            ],
          },
          limit: 50,
          depth: 1,
          overrideAccess: true,
        })

        for (const ticket of ticketsToClose.docs) {
          try {
            const t = ticket as any
            const client = typeof t.client === 'object' ? t.client : null
            const ticketNumber = t.ticketNumber || 'TK-????'
            const subject = t.subject || 'Support'
            const closeTotalDays = REMIND_AFTER_DAYS + CLOSE_AFTER_REMIND_DAYS
            // Was this ticket closed via a manual reminder's explicit deadline,
            // or via the legacy day-based flow? Drives the wording below.
            const viaSchedule = !!t.autoCloseScheduledAt
              && new Date(t.autoCloseScheduledAt).getTime() <= now.getTime()
            const noteBody = viaSchedule
              ? 'Ticket résolu automatiquement — relance manuelle restée sans réponse du client'
              : `Ticket résolu automatiquement — sans réponse client depuis ${closeTotalDays} jours`

            await dbCreate(payload, slugs.ticketMessages, {
              data: {
                ticket: t.id,
                body: noteBody,
                authorType: 'admin',
                isInternal: true,
                skipNotification: true,
              },
              overrideAccess: true,
            })

            await dbUpdate(payload, slugs.tickets, {
              id: t.id,
              // Clear the armed deadline so a later manual reopen can't be
              // closed instantly by a stale timestamp.
              data: { status: 'resolved', autoCloseScheduledAt: null },
              overrideAccess: true,
            })

            if (client?.email) {
              const portalUrl = `${baseUrl}/support/tickets/${t.id}`
              await payload.sendEmail({
                to: client.email,
                replyTo: settings.email.replyToAddress || process.env.SUPPORT_REPLY_TO || '',
                subject: `[${ticketNumber}] Ticket résolu — ${subject}`,
                html: `<div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
                  <p>Bonjour <strong>${escapeHtml(client.firstName || '')}</strong>,</p>
                  <p>Votre ticket <strong>${escapeHtml(ticketNumber)}</strong> — <em>${escapeHtml(subject)}</em> — a été résolu automatiquement ${viaSchedule ? 'faute de réponse de votre part' : `après ${closeTotalDays} jours sans réponse`}.</p>
                  <p>Si vous avez encore besoin d'aide, n'hésitez pas à rouvrir ce ticket ou à en créer un nouveau.</p>
                  <p><a href="${portalUrl}">Consulter le ticket</a></p>
                </div>`,
              })
            }

            results.closed++
          } catch (err) {
            console.error(`[auto-close] Error closing ticket ${(ticket as any).id}:`, err)
            results.errors++
          }
        }

        return Response.json({
          success: true,
          ...results,
          timestamp: now.toISOString(),
        })
      } catch (error) {
        console.error('[auto-close] Error:', error)
        return Response.json({ error: 'Erreur interne' }, { status: 500 })
      }
    },
  }
}
