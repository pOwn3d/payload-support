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
