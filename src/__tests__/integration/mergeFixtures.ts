import type { Payload, PayloadRequest } from 'payload'
import { createMergeClientsEndpoint } from '../../endpoints/merge-clients'
import { createMergeTicketsEndpoint } from '../../endpoints/merge-tickets'
import { DEFAULT_SLUGS, FIXED_SLUGS } from '../../utils/slugs'

/** Shared fixtures of the delete / merge integration tests. */

export const slugs = DEFAULT_SLUGS
export const { ticketFeedback: FEEDBACK, ticketCollaborators: COLLABORATORS, clientSummaries: SUMMARIES } = FIXED_SLUGS
export const PW = 'test-pw-12345'

export type Doc = { id: number | string } & Record<string, any>

let sequence = 0

export function fixtures(payload: Payload) {
  const create = (collection: string, data: Record<string, unknown>): Promise<Doc> =>
    // No transaction around the seeding: with `transactionOptions`, plugin hooks
    // that write without `req` would find the database locked by their own create.
    (payload.create as any)({ collection, data, overrideAccess: true, disableTransaction: true })

  const client = () => {
    const n = ++sequence
    return create(slugs.supportClients, {
      email: `merge-${n}@example.com`, password: PW, firstName: 'C', lastName: String(n), company: 'Co',
    })
  }

  const staff = () => create(slugs.users, { email: `staff-${++sequence}@example.com`, password: PW, name: 'Staff' })

  const ticket = (owner: Doc, data: Record<string, unknown> = {}) =>
    create(slugs.tickets, { subject: `T${++sequence}`, client: owner.id, status: 'open', ...data })

  const message = (t: Doc, data: Record<string, unknown> = {}) =>
    create(slugs.ticketMessages, {
      ticket: t.id, body: 'hello', authorType: 'admin', skipNotification: true, ...data,
    })

  const collaborator = (t: Doc, guest: Doc, invitedBy: Doc, role = 'viewer', byClient = false) =>
    create(COLLABORATORS, {
      ticket: t.id,
      client: guest.id,
      email: guest.email,
      role,
      invitedBy: { relationTo: byClient ? slugs.supportClients : slugs.users, value: invitedBy.id },
    })

  const feedback = (t: Doc, owner: Doc, rating = 4) =>
    create(FEEDBACK, { ticket: t.id, client: owner.id, rating })

  /** Ids of the rows matching `where`, sorted. */
  const ids = async (collection: string, where: Record<string, unknown>) =>
    (await payload.find({
      collection: collection as never, where: where as never, pagination: false, depth: 0, overrideAccess: true,
    })).docs.map((d: any) => d.id).sort()

  const count = async (collection: string, where: Record<string, unknown>) =>
    (await payload.count({ collection: collection as never, where: where as never, overrideAccess: true })).totalDocs

  const call = async (endpoint: 'tickets' | 'clients', user: Doc, body: Record<string, unknown>) => {
    const create_ = endpoint === 'tickets' ? createMergeTicketsEndpoint : createMergeClientsEndpoint
    const req = {
      payload,
      user: { ...user, collection: slugs.users },
      json: async () => body,
    } as unknown as PayloadRequest
    const response = await create_(slugs).handler!(req)
    return { status: response.status, body: (await response.json()) as any }
  }

  return { create, client, staff, ticket, message, collaborator, feedback, ids, count, call }
}
