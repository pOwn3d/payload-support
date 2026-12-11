import type { CollectionConfig, CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionBeforeChangeHook, CollectionBeforeDeleteHook, PayloadRequest } from 'payload'
import { isolateObjectProperty, type Payload } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { dbDelete } from '../utils/db'
import { agentLinkedWhere } from '../utils/teamAccess'
import { assertTransactionAlive, lockTicketRow, rollbackHooks, serverReq } from '../utils/transaction'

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

/**
 * `direct` writes the total through the adapter, without hooks or validation: for
 * the ticket an entry has just left, which an old value of its own must not block.
 */
async function recalculateTicketTime(
  payload: Payload,
  slugs: CollectionSlugs,
  ticketId: number | string,
  req?: PayloadRequest,
  direct = false,
): Promise<void> {
  const totalTimeMinutes = await sumTicketTime(payload, slugs, ticketId, req)
  const write = { collection: slugs.tickets, id: ticketId, data: { totalTimeMinutes }, req }
  if (direct) await payload.db.updateOne(write)
  else await payload.update({ ...write, overrideAccess: true })
}

/** Ticket rollups waiting their turn, per operation then per ticket. */
const queuedRollups = new WeakMap<PayloadRequest, Map<string, Promise<void>>>()

/**
 * Entries selected in their list are edited, moved or deleted side by side, on one
 * `req`. Ticket updates that overlap duplicate its `hasMany` rows, so they take turns.
 */
function recalculateInTurn(
  slugs: CollectionSlugs,
  ticketId: number | string,
  req: PayloadRequest,
  direct = false,
): Promise<void> {
  const queue = queuedRollups.get(req) ?? new Map<string, Promise<void>>()
  queuedRollups.set(req, queue)
  // A `req` of its own: a ticket hook deleting an entry with the one it was
  // given would otherwise wait for the very update it runs in.
  const run = async () => {
    // A turn that failed may have rolled the transaction back: write nothing outside it.
    await assertTransactionAlive(req)
    await recalculateTicketTime(req.payload, slugs, ticketId, isolateObjectProperty(req, ['context']), direct)
  }
  const turn = (queue.get(String(ticketId)) ?? Promise.resolve()).then(run, run)
  queue.set(String(ticketId), turn)
  return turn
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
  const result = await dbDelete<{ errors?: Array<{ message: string }> }>(req.payload, slugs.timeEntries, {
    where: { ticket: { equals: ticketId } },
    overrideAccess: true,
    req: entriesReq,
  })
  // Delete-many collects per-document errors instead of throwing.
  if (result?.errors?.length) {
    throw new Error(`Could not delete the ${slugs.timeEntries} of ticket ${ticketId}: ${result.errors[0].message}`)
  }
  await req.payload.db.updateOne({
    collection: slugs.tickets as never,
    id: ticketId,
    data: { totalTimeMinutes: await sumTicketTime(req.payload, slugs, ticketId, req) },
    returning: false,
    req,
  })
}

/**
 * Locks every ticket whose total this write changes: a moved entry rewrites the
 * ticket it leaves too. Always lowest id first, so two opposite moves queue.
 */
function createLockTicket(slugs: CollectionSlugs): CollectionBeforeChangeHook {
  return async ({ data, originalDoc, req }) => {
    const tickets = new Map<string, unknown>()
    for (const ticket of [originalDoc?.ticket, data.ticket ?? originalDoc?.ticket]) {
      const id = ticket && typeof ticket === 'object' ? (ticket as { id?: unknown }).id : ticket
      if (id !== undefined && id !== null && id !== '') tickets.set(String(id), id)
    }
    for (const key of [...tickets.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      await lockTicketRow(req, slugs.tickets, tickets.get(key))
    }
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
  return async ({ doc, previousDoc, req }) => {
    if (!doc.ticket) return
    const ticketId = typeof doc.ticket === 'object' ? doc.ticket.id : doc.ticket
    // An entry moved to another ticket must leave the total it was counted in.
    // That ticket is written through the adapter: validating all of it would let
    // an old value of its own block the move, with the new total never written.
    const previous = previousDoc?.ticket
    const previousId = previous && typeof previous === 'object' ? previous.id : previous
    if (previousId && String(previousId) !== String(ticketId)) {
      await recalculateInTurn(slugs, previousId, req, true)
    }
    await recalculateInTurn(slugs, ticketId, req)
  }
}

/**
 * Deleting a time entry has to re-roll the ticket total too. Without this the
 * rollup only ever grows: `tickets.totalTimeMinutes` is what staff views and
 * exports show, so a removed entry stayed counted forever.
 */
function createRecalculateTicketTimeOnDelete(slugs: CollectionSlugs): CollectionAfterDeleteHook {
  return async ({ doc, req }) => {
    if (!doc?.ticket) return
    const ticketId = typeof doc.ticket === 'object' ? doc.ticket.id : doc.ticket
    if (req.context?.[DELETED_WITH_TICKET] === String(ticketId)) return
    try {
      await recalculateInTurn(slugs, ticketId, req)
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
