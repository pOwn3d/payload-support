import type { Payload, Where } from 'payload'
import type { CollectionSlugs } from './slugs'
import { dbCount, dbFind } from './db'

/** Team scoping is opt-in — off by default so existing installs are unaffected. */
export function isTeamScopingEnabled(): boolean {
  return process.env.SUPPORT_TEAM_SCOPING === '1' || process.env.SUPPORT_TEAM_SCOPING === 'true'
}

/** Resolve the team IDs an agent belongs to. */
export async function resolveAgentTeamIds(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: number | string,
): Promise<Array<number | string>> {
  try {
    const teams = await dbFind(payload, slugs.supportTeams, {
      where: { members: { in: [userId] } },
      limit: 200,
      depth: 0,
      overrideAccess: true,
    })
    return teams.docs.map((t) => (t as { id: number | string }).id)
  } catch {
    return []
  }
}

/*
 * Agent scope, shared by the collection access rules and the plugin endpoints.
 *
 * Every `agent*Where` helper returns `undefined` when team scoping is off, so the
 * caller keeps its query unchanged (`?? true` in an access rule). Linked records
 * are filtered on a resolved id list rather than on a nested relationship path
 * (`ticket.team`), whose behaviour through the SQLite adapter is not guaranteed.
 */

type Id = number | string

/** Matches no row: an empty `in` list must never read as "no filter". */
const NO_ID = -1

const orNone = (ids: Id[]): Id[] => (ids.length > 0 ? ids : [NO_ID])

/** Tickets of the agent's teams, plus team-less ones. */
export async function agentTicketWhere(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const teamIds = await resolveAgentTeamIds(payload, slugs, userId)
  return { or: [{ team: { in: orNone(teamIds) } }, { team: { exists: false } }] }
}

/** Every ticket outside the agent's scope. */
async function findHiddenTickets(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
): Promise<Array<{ id: Id; ticketNumber?: string; chatSession?: string; client?: Id }>> {
  const teamIds = await resolveAgentTeamIds(payload, slugs, userId)
  const hidden = await dbFind(payload, slugs.tickets, {
    where: { and: [{ team: { exists: true } }, { team: { not_in: orNone(teamIds) } }] },
    select: { ticketNumber: true, chatSession: true, client: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  return hidden.docs
}

/**
 * Records attached to a ticket through `field`. With `allowUnlinked`, records
 * that carry no ticket at all stay visible.
 */
export async function agentLinkedWhere(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
  { field = 'ticket', allowUnlinked = false }: { field?: string; allowUnlinked?: boolean } = {},
): Promise<Where | undefined> {
  const scope = await agentTicketWhere(payload, slugs, userId)
  if (!scope) return undefined
  const visible = await dbFind(payload, slugs.tickets, {
    where: scope,
    select: {},
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  const linked: Where = { [field]: { in: orNone(visible.docs.map((t) => t.id as Id)) } }
  return allowUnlinked ? { or: [{ [field]: { exists: false } }, linked] } : linked
}

/** Records that reference a ticket by its number rather than by relationship. */
export async function agentTicketNumberWhere(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const numbers = (await findHiddenTickets(payload, slugs, userId)).flatMap((t) => t.ticketNumber || [])
  if (numbers.length === 0) return undefined
  return { or: [{ ticketNumber: { exists: false } }, { ticketNumber: { not_in: numbers } }] }
}

/**
 * Live-chat messages: filtered on their ticket link, and on their session since
 * a ticket can own a whole session without every message carrying the link.
 */
export async function agentChatWhere(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
): Promise<Where | undefined> {
  const linked = await agentLinkedWhere(payload, slugs, userId, { allowUnlinked: true })
  if (!linked) return undefined
  const sessions = (await findHiddenTickets(payload, slugs, userId)).flatMap((t) => t.chatSession || [])
  return sessions.length > 0 ? { and: [linked, { session: { not_in: sessions } }] } : linked
}

/**
 * Per-client digests are built from the whole ticket history of a client, so
 * they are only visible when none of that history is outside the agent's scope.
 */
export async function agentClientSummaryWhere(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const clients = (await findHiddenTickets(payload, slugs, userId)).flatMap((t) => t.client ?? [])
  return clients.length > 0 ? { client: { not_in: [...new Set(clients)] } } : undefined
}

export async function agentCanSeeClientHistory(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
  clientId: Id,
): Promise<boolean> {
  if (!isTeamScopingEnabled()) return true
  const hidden = await findHiddenTickets(payload, slugs, userId)
  return !hidden.some((t) => String(t.client) === String(clientId))
}

export async function agentCanSeeTicket(
  payload: Payload,
  slugs: CollectionSlugs,
  userId: Id,
  ticketId: Id,
): Promise<boolean> {
  const scope = await agentTicketWhere(payload, slugs, userId)
  if (!scope) return true
  const found = await dbCount(payload, slugs.tickets, {
    where: { and: [{ id: { equals: ticketId } }, scope] },
    overrideAccess: true,
  })
  return found.totalDocs > 0
}

/** Narrows a query with an agent scope; leaves it untouched when there is none. */
export function withScope(where: Where | undefined, scope: Where | undefined): Where | undefined {
  if (!scope) return where
  return where ? { and: [where, scope] } : scope
}
