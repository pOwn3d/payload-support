import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { collectBilling, parsePeriod, roundCents } from '../utils/billing'

/**
 * GET /api/support/billing?from=YYYY-MM-DD&to=YYYY-MM-DD&projectId=...&tz=Europe/Paris
 * Admin-only endpoint returning billing data. Both days are included.
 *
 * Lists the billable tickets worked on during the period, plus those active
 * (updated/created/resolved) without any time entry, so the admin can spot
 * tickets where time was forgotten. Rules: see `utils/billing`.
 */
export function createBillingEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/billing',
    method: 'get',
    handler: async (req) => {
      try {
        requireAdmin(req, slugs)

        const url = new URL(req.url!)
        const from = url.searchParams.get('from')
        const to = url.searchParams.get('to')

        if (!from || !to) {
          return Response.json({ error: 'Missing from/to params' }, { status: 400 })
        }

        const projectId = url.searchParams.get('projectId')

        const period = parsePeriod(from, to, url.searchParams.get('tz'))
        if (!period) {
          return Response.json({ error: 'Invalid from/to date or tz' }, { status: 400 })
        }

        const rows = await collectBilling(req, slugs, {
          period,
          projectId,
          includeIdle: true,
          // Bound the payload to only the fields the report consumes (skips body,
          // richText, SLA fields, etc.) while keeping project/client populated.
          select: {
            ticketNumber: true,
            subject: true,
            status: true,
            aiSummary: true,
            aiSummaryGeneratedAt: true,
            aiSummaryStatus: true,
            project: true,
            client: true,
          },
        })

        // Group by project
        const projectGroups = new Map<string, {
          project: { id: number; name: string } | null
          client: { company: string } | null
          tickets: Array<{
            id: number
            ticketNumber: string
            subject: string
            status: string
            entries: Array<{ duration: number; description: string; date: string; hourly: boolean }>
            totalMinutes: number
            hourlyMinutes: number
            billedAmount: number | null
            isFlat: boolean
            hasNoTimeEntries: boolean
            aiSummary: string | null
            aiSummaryGeneratedAt: string | null
            aiSummaryStatus: string | null
          }>
          totalMinutes: number
          totalBilledAmount: number
        }>()

        for (const row of rows) {
          const t = row.ticket as any

          const project = typeof t.project === 'object' && t.project
            ? { id: t.project.id, name: t.project.name || 'Sans nom' }
            : null

          const projectKey = project ? String(project.id) : 'no-project'

          if (!projectGroups.has(projectKey)) {
            let clientInfo: { company: string } | null = null
            if (project && typeof t.project === 'object' && t.project) {
              const proj = t.project as any
              if (typeof proj.client === 'object' && proj.client) {
                clientInfo = { company: proj.client.company || '' }
              }
            }
            if (!clientInfo && typeof t.client === 'object' && t.client) {
              clientInfo = { company: t.client.company || '' }
            }

            projectGroups.set(projectKey, {
              project,
              client: clientInfo,
              tickets: [],
              totalMinutes: 0,
              totalBilledAmount: 0,
            })
          }

          projectGroups.get(projectKey)!.tickets.push({
            id: t.id,
            ticketNumber: t.ticketNumber || '',
            subject: t.subject || '',
            status: t.status || '',
            entries: row.entries,
            totalMinutes: row.minutes,
            hourlyMinutes: row.hourlyMinutes,
            // The fixed amount counted in this period (flat price, or recorded
            // `billedAmount`); null when there is none or it belongs elsewhere.
            billedAmount: row.flatAmount,
            isFlat: row.isFlat,
            hasNoTimeEntries: row.hasNoTimeEntries,
            aiSummary: t.aiSummary || null,
            aiSummaryGeneratedAt: t.aiSummaryGeneratedAt || null,
            aiSummaryStatus: t.aiSummaryStatus || null,
          })
          const group = projectGroups.get(projectKey)!
          group.totalMinutes += row.minutes
          group.totalBilledAmount = roundCents(group.totalBilledAmount + (row.flatAmount ?? 0))
        }

        const groups = Array.from(projectGroups.values())
        const grandTotalMinutes = groups.reduce((sum, g) => sum + g.totalMinutes, 0)
        const grandTotalBilledAmount = roundCents(groups.reduce((sum, g) => sum + g.totalBilledAmount, 0))
        const ticketsWithoutTime = groups.reduce(
          (sum, g) => sum + g.tickets.filter((t) => t.hasNoTimeEntries).length,
          0,
        )

        return new Response(JSON.stringify({
          groups,
          grandTotalMinutes,
          grandTotalBilledAmount,
          ticketsWithoutTime,
        }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        })
      } catch (err) {
        const authResponse = handleAuthError(err)
        if (authResponse) return authResponse
        console.error('[billing] Error:', err)
        return Response.json({ error: 'Internal server error' }, { status: 500 })
      }
    },
  }
}
