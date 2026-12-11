import type { CollectionConfig, CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionBeforeChangeHook, CollectionBeforeDeleteHook, PayloadRequest } from 'payload'
import { isolateObjectProperty, type Payload } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { dbDelete } from '../utils/db'
import { agentLinkedWhere } from '../utils/teamAccess'
import { lockTicketRow, rollbackHooks, serverReq } from '../utils/transaction'

// ─── Hooks ───────────────────────────────────────────────

/**
 * `req` is forwarded to every operation so the rollup joins the caller's
 * transaction. Reading or writing outside it would see a stale total and, on
 * SQLite, contend with the very transaction that triggered the hook.
 */
async function sumTicketTime(
  payload: Payload,
  slugs: CollectionSlugs,
  ticketId: number | string,
  req?: PayloadRequest,
): Promise<number> {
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

  return totalMinutes
}

async function recalculateTicketTime(
  payload: Payload,
  slugs: CollectionSlugs,
  ticketId: number | string,
  req?: PayloadRequest,
): Promise<void> {
  await payload.update({
    collection: slugs.tickets,
    id: ticketId,
    data: { totalTimeMinutes: await sumTicketTime(payload, slugs, ticketId, req) },
    overrideAccess: true,
    req,
  })
}

/** `req.context` key naming the ticket whose entries go because it is being deleted. */
const DELETED_WITH_TICKET = 'supportDeletedWithTicket'

/**
 * Deletes the time entries of a ticket that is itself being deleted. The ticket
 * must not go through `payload.update` then: that runs its hooks and automation
 * rules, and rewrites every field and relation. Entries removed side by side
 * duplicate its `hasMany` rows, and a linked ticket deleted at the same time is
 * written back, which the database refuses. Only the total is written, straight
 * to the column, so it stays true if the ticket deletion fails afterwards.
 */
export async function deleteTimeOfDeletedTicket(
  req: PayloadRequest,
  slugs: CollectionSlugs,
  ticketId: number | string,
): Promise<void> {
  const entriesReq = isolateObjectProperty(req, ['context'])
  entriesReq.context = { ...req.context, [DELETED_WITH_TICKET]: String(ticketId) }
  await dbDelete(req.payload, slugs.timeEntries, {
    where: { ticket: { equals: ticketId } },
    overrideAccess: true,
    req: entriesReq,
  })
  await req.payload.db.updateOne({
    collection: slugs.tickets as never,
    id: ticketId,
    data: { totalTimeMinutes: await sumTicketTime(req.payload, slugs, ticketId, req) },
    returning: false,
    req,
  })
}

function createLockTicket(slugs: CollectionSlugs): CollectionBeforeChangeHook {
  return async ({ data, originalDoc, req }) => {
    await lockTicketRow(req, slugs.tickets, data.ticket ?? originalDoc?.ticket)
    return data
  }
}

/** Same queue for deletions: two rollups would each still count the other entry. */
function createLockTicketOnDelete(slugs: CollectionSlugs): CollectionBeforeDeleteHook {
  return async ({ id, req }) => {
    const entry = await req.payload.findByID({
      collection: slugs.timeEntries,
      id,
      depth: 0,
      overrideAccess: true,
      disableErrors: true,
      req: serverReq(req),
    })
    if (entry?.ticket) await lockTicketRow(req, slugs.tickets, entry.ticket)
  }
}

function createRecalculateTicketTime(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, req }) => {
    if (!doc.ticket) return
    const ticketId = typeof doc.ticket === 'object' ? doc.ticket.id : doc.ticket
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
    if (req.context?.[DELETED_WITH_TICKET] === String(ticketId)) return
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
      ...rollbackHooks,
      beforeChange: [createLockTicket(slugs)],
      afterChange: [createRecalculateTicketTime(slugs)],
      beforeDelete: [createLockTicketOnDelete(slugs)],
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
