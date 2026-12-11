import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { requireAdmin, handleAuthError } from '../utils/auth'
import { dbFind } from '../utils/db'
import { agentTicketWhere } from '../utils/teamAccess'

/**
 * One quoted CSV cell. A spreadsheet runs a cell starting with `= + - @` (or a
 * leading tab / line break) as a formula, so such a value is prefixed with `'`.
 */
function csvCell(value: unknown): string {
  const text = String(value ?? '')
  const safe = /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text
  return `"${safe.replace(/"/g, '""')}"`
}

/**
 * GET /api/support/export-csv
 * Admin-only endpoint to export all tickets as CSV.
 */
export function createExportCsvEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/export-csv',
    method: 'get',
    handler: async (req) => {
      try {
        const payload = req.payload

        requireAdmin(req, slugs)

        const PAGE_SIZE = 500
        let page = 1
        let hasMore = true
        const allDocs: Array<Record<string, unknown>> = []

        const scope = await agentTicketWhere(req, slugs)

        while (hasMore) {
          const batch = await dbFind(payload, slugs.tickets, {
            where: scope,
            limit: PAGE_SIZE,
            page,
            depth: 1,
            sort: '-createdAt',
            overrideAccess: true,
          })
          allDocs.push(...(batch.docs as unknown as Array<Record<string, unknown>>))
          hasMore = batch.hasNextPage ?? false
          page++
        }

        const csvHeaders = [
          'N° Ticket', 'Sujet', 'Statut', 'Priorité', 'Catégorie',
          'Client', 'Email Client', 'Projet', 'Tags', 'Assigné à',
          'Temps (min)', 'Créé le', 'Première réponse', 'Résolu le',
        ]

        const csvRows = allDocs.map((t) => {
          const client = typeof t.client === 'object' ? (t.client as Record<string, unknown>) : null
          const project = typeof t.project === 'object' ? (t.project as Record<string, unknown>) : null
          const assignedTo = typeof t.assignedTo === 'object' ? (t.assignedTo as Record<string, unknown>) : null
          const tags = Array.isArray(t.tags) ? t.tags.join(', ') : ''

          return [
            t.ticketNumber || '',
            t.subject || '',
            t.status || '',
            t.priority || '',
            t.category || '',
            client?.company || '',
            client?.email || '',
            project?.name || '',
            tags,
            assignedTo?.email || '',
            t.totalTimeMinutes || 0,
            t.createdAt ? new Date(String(t.createdAt)).toISOString() : '',
            t.firstResponseAt ? new Date(String(t.firstResponseAt)).toISOString() : '',
            t.resolvedAt ? new Date(String(t.resolvedAt)).toISOString() : '',
          ].map(csvCell).join(',')
        })

        const csv = [csvHeaders.join(','), ...csvRows].join('\n')

        return new Response(csv, {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="tickets-export-${new Date().toISOString().split('T')[0]}.csv"`,
          },
        })
      } catch (error) {
        const authResponse = handleAuthError(error)
        if (authResponse) return authResponse
        console.error('[export-csv] Error:', error)
        return Response.json({ error: 'Internal error' }, { status: 500 })
      }
    },
  }
}
