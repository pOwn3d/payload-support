import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { dbFind } from '../utils/db'
import { agentTicketWhere, withScope } from '../utils/teamAccess'

/**
 * GET /api/support/sla-check
 * Returns tickets currently breaching or at risk of breaching SLA. Admin-only.
 */
export function createSlaCheckEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/sla-check',
    method: 'get',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireAdmin(req, slugs)

        const now = new Date()
        const nowISO = now.toISOString()

        const scope = await agentTicketWhere(payload, slugs, req.user.id)

        const { docs: tickets } = await dbFind(payload, slugs.tickets, {
          where: withScope({
            and: [
              { status: { in: ['open', 'waiting_client'] } },
              {
                or: [
                  { slaFirstResponseDue: { exists: true } },
                  { slaResolutionDue: { exists: true } },
                ],
              },
            ],
          }, scope),
          limit: 500,
          depth: 1,
          overrideAccess: true,
          select: {
            ticketNumber: true,
            subject: true,
            status: true,
            priority: true,
            client: true,
            assignedTo: true,
            slaPolicy: true,
            slaFirstResponseDue: true,
            slaResolutionDue: true,
            slaFirstResponseBreached: true,
            slaResolutionBreached: true,
            slaPausedAt: true,
            firstResponseAt: true,
            createdAt: true,
          },
        })

        const breached: Array<Record<string, unknown>> = []
        const atRisk: Array<Record<string, unknown>> = []

        for (const ticket of tickets) {
          const t = ticket as any
          const ticketData = {
            id: t.id,
            ticketNumber: t.ticketNumber,
            subject: t.subject,
            status: t.status,
            priority: t.priority,
            client: t.client,
            assignedTo: t.assignedTo,
            createdAt: t.createdAt,
            breachTypes: [] as string[],
            riskTypes: [] as string[],
          }

          // Check first response SLA
          if (t.slaFirstResponseDue && !t.firstResponseAt) {
            const deadline = new Date(t.slaFirstResponseDue)
            if (now > deadline) {
              ticketData.breachTypes.push('first_response')
            } else {
              const created = new Date(t.createdAt)
              const totalWindow = deadline.getTime() - created.getTime()
              const elapsed = now.getTime() - created.getTime()
              if (totalWindow > 0 && elapsed / totalWindow >= 0.8) {
                ticketData.riskTypes.push('first_response')
              }
            }
          }

          // Check resolution SLA.
          //
          // A ticket sitting in `waiting_client` has its resolution clock
          // stopped, but `createPauseSlaOnHold` only pushes `slaResolutionDue`
          // forward when the ticket LEAVES that status. During the pause the
          // stored deadline is stale by exactly the elapsed pause, so comparing
          // it to `now` reports a breach the server does not consider one — and
          // this endpoint is what feeds the escalation mail.
          if (t.slaResolutionDue) {
            const pausedMs = t.slaPausedAt
              ? Math.max(0, now.getTime() - new Date(t.slaPausedAt).getTime())
              : 0
            const deadline = new Date(new Date(t.slaResolutionDue).getTime() + pausedMs)
            if (now > deadline) {
              ticketData.breachTypes.push('resolution')
            } else {
              const created = new Date(t.createdAt)
              const totalWindow = deadline.getTime() - created.getTime()
              const elapsed = now.getTime() - created.getTime()
              if (totalWindow > 0 && elapsed / totalWindow >= 0.8) {
                ticketData.riskTypes.push('resolution')
              }
            }
          }

          if (ticketData.breachTypes.length > 0) {
            breached.push(ticketData)
          } else if (ticketData.riskTypes.length > 0) {
            atRisk.push(ticketData)
          }
        }

        return new Response(JSON.stringify({ breached, atRisk, checkedAt: nowISO, totalChecked: tickets.length }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, max-age=60, stale-while-revalidate=120',
          },
        })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[sla-check] Error:', error)
        return Response.json({ error: 'Internal error' }, { status: 500 })
      }
    },
  }
}
