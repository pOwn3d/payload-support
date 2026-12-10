import type { CollectionConfig, CollectionAfterChangeHook, CollectionAfterDeleteHook, PayloadRequest } from 'payload'
import type { Payload } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { agentLinkedWhere } from '../utils/teamAccess'

// ─── Hooks ───────────────────────────────────────────────

/**
 * `req` is forwarded to every operation so the rollup joins the caller's
 * transaction. Reading or writing outside it would see a stale total and, on
 * SQLite, contend with the very transaction that triggered the hook.
 */
async function recalculateTicketTime(
  payload: Payload,
  slugs: CollectionSlugs,
  ticketId: number | string,
  req?: PayloadRequest,
  direct = false,
): Promise<void> {
  // Sum all time entries for this ticket, paginating to avoid loading all at once
  let totalMinutes = 0
  let page = 1
  let hasMore = true

  while (hasMore) {
    const entries = await payload.find({
      collection: slugs.timeEntries,
      where: { ticket: { equals: ticketId } },
      limit: 100,
      page,
      depth: 0,
      overrideAccess: true,
      select: { duration: true },
      req,
    })

    for (const entry of entries.docs) {
      totalMinutes += ((entry.duration as number) || 0)
    }

    hasMore = entries.hasNextPage ?? false
    page++
  }

  const write = { collection: slugs.tickets, id: ticketId, data: { totalTimeMinutes: totalMinutes }, req }
  if (direct) await payload.db.updateOne(write)
  else await payload.update({ ...write, overrideAccess: true })
}

function createRecalculateTicketTime(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, req }) => {
    if (!doc.ticket) return
    const ticketId = typeof doc.ticket === 'object' ? doc.ticket.id : doc.ticket
    // An entry moved to another ticket must leave the total it was counted in.
    // That ticket is written through the adapter: validating all of it would let
    // an old value of its own block the move, with the new total never written.
    const previous = previousDoc?.ticket
    const previousId = previous && typeof previous === 'object' ? previous.id : previous
    if (previousId && String(previousId) !== String(ticketId)) {
      await recalculateTicketTime(req.payload, slugs, previousId, req, true)
    }
    await recalculateTicketTime(req.payload, slugs, ticketId, req)
  }
}

/**
 * Deleting a time entry has to re-roll the ticket total too. Without this the
 * rollup only ever grows: `tickets.totalTimeMinutes` is what the invoice endpoint
 * and the CRM view bill on, so a removed entry stayed billed forever.
 */
function createRecalculateTicketTimeOnDelete(slugs: CollectionSlugs): CollectionAfterDeleteHook {
  return async ({ doc, req }) => {
    if (!doc?.ticket) return
    const ticketId = typeof doc.ticket === 'object' ? doc.ticket.id : doc.ticket
    if (req.context?.[`deletingTicket:${ticketId}`]) return
    try {
      await recalculateTicketTime(req.payload, slugs, ticketId, req)
    } catch (err) {
      // The entry is already gone; never fail the delete on the rollup refresh.
      console.error('[support] Failed to recalculate ticket time after delete:', err)
    }
  }
}

// ─── Collection factory ──────────────────────────────────

export function createTimeEntriesCollection(slugs: CollectionSlugs): CollectionConfig {
  return {
    slug: slugs.timeEntries,
    labels: {
      singular: 'Entrée de temps',
      plural: 'Entrées de temps',
    },
    admin: {
      group: 'Gestion',
      defaultColumns: ['ticket', 'duration', 'description', 'date'],
    },
    fields: [
      {
        name: 'ticket',
        type: 'relationship',
        relationTo: slugs.tickets,
        required: true,
        label: 'Ticket',
      },
      {
        type: 'row',
        fields: [
          {
            name: 'duration',
            type: 'number',
            required: true,
            label: 'Durée (minutes)',
            min: 1,
            admin: { width: '50%' },
          },
          {
            name: 'date',
            type: 'date',
            required: true,
            label: 'Date',
            defaultValue: () => new Date().toISOString(),
            admin: { width: '50%', date: { displayFormat: 'dd/MM/yyyy' } },
          },
        ],
      },
      {
        name: 'description',
        type: 'textarea',
        label: 'Description du travail',
      },
      {
        name: 'billable',
        type: 'checkbox',
        defaultValue: true,
        label: 'Facturable',
      },
      {
        name: 'agent',
        type: 'relationship',
        relationTo: slugs.users,
        label: 'Agent',
      },
    ],
    hooks: {
      afterChange: [createRecalculateTicketTime(slugs)],
      afterDelete: [createRecalculateTicketTimeOnDelete(slugs)],
    },
    access: {
      create: ({ req }) => req.user?.collection === slugs.users,
      read: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentLinkedWhere(req, slugs)) ?? true
      },
      update: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentLinkedWhere(req, slugs)) ?? true
      },
      delete: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentLinkedWhere(req, slugs)) ?? true
      },
    },
    timestamps: true,
  }
}
