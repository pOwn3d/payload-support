import type { Where } from 'payload'

/**
 * Messages already visible to the ticket's client: no internal note, no scheduled
 * reply still waiting to be sent. Anything leaving the team (recap email, AI
 * prompt) reads through this.
 */
export function publishedMessagesWhere(ticketId: number | string): Where {
  return {
    and: [
      { ticket: { equals: ticketId } },
      { isInternal: { not_equals: true } },
      { or: [{ scheduledAt: { exists: false } }, { scheduledSent: { equals: true } }] },
    ],
  }
}

type ScheduledState = { scheduledAt?: unknown; scheduledSent?: unknown }

const isWaiting = (message: ScheduledState): boolean => Boolean(message.scheduledAt) && !message.scheduledSent

/** True on the write that publishes a message: its creation, or the sending of a scheduled reply. */
export function isNewlyPublished(
  doc: ScheduledState,
  previousDoc: ScheduledState | undefined,
  operation: 'create' | 'update',
): boolean {
  if (isWaiting(doc)) return false
  return operation === 'create' || (!!previousDoc && isWaiting(previousDoc))
}
