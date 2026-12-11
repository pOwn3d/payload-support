import type { PayloadRequest, Where } from 'payload'
import type { CollectionSlugs } from './slugs'
import { dbCount } from './db'
import { serverReq } from './transaction'

/** Team scoping is opt-in — off by default so existing installs are unaffected. */
export function isTeamScopingEnabled(): boolean {
  return process.env.SUPPORT_TEAM_SCOPING === '1' || process.env.SUPPORT_TEAM_SCOPING === 'true'
}

type Id = number | string

/**
 * What a scope is resolved from. Results are memoised on this object, so a
 * long-lived caller (a stream) passes a fresh one each time it needs a new read.
 */
type ScopeReq = Pick<PayloadRequest, 'payload' | 'user'> & Partial<Pick<PayloadRequest, 'transactionID'>>

const perRequest = new WeakMap<object, Map<string, Promise<unknown>>>()

/** Runs `load` once per request and user: `/api/access` replays every access rule. */
function once<T>(req: ScopeReq, key: string, load: () => Promise<T>): Promise<T> {
  let entries = perRequest.get(req)
  if (!entries) perRequest.set(req, (entries = new Map()))
  const entry = `${req.user?.collection}:${req.user?.id}:${key}`
  let result = entries.get(entry) as Promise<T> | undefined
  if (!result) entries.set(entry, (result = load()))
  return result
}

/** Narrow read straight from the adapter: no hooks, no population. */
async function readRows<T>(
  req: ScopeReq,
  collection: string,
  where: Where,
  select: Record<string, true>,
): Promise<T[]> {
  const result = await req.payload.db.find({
    collection: collection as never,
    where,
    select,
    pagination: false,
    req,
  })
  return result.docs as unknown as T[]
}

/** Resolve the team IDs the current agent belongs to. */
function resolveAgentTeamIds(req: ScopeReq, slugs: CollectionSlugs): Promise<Id[]> {
  return once(req, 'teams', async () => {
    try {
      const teams = await readRows<{ id: Id }>(req, slugs.supportTeams, { members: { in: [req.user?.id] } }, {})
      return teams.map((t) => t.id)
    } catch {
      return []
    }
  })
}

/*
 * Agent scope, shared by the collection access rules and the plugin endpoints.
 *
 * Every `agent*Where` helper returns `undefined` when team scoping is off, so the
 * caller keeps its query unchanged (`?? true` in an access rule). Records linked
 * to a ticket are filtered through the relationship (`ticket.team`), so the query
 * stays the same size whatever the number of tickets.
 */

/** Matches no row: an empty `in` list must never read as "no filter". */
const NO_ID = -1

const NOTHING: Where = { id: { equals: NO_ID } }

/**
 * Longest id list put in a query. SQLite binds at most 32 766 values per
 * statement; past this, the filters that need a list show less instead of failing.
 */
export const MAX_BOUND_VALUES = 30_000

/** Same limit for client ids: Payload binds each value of a relationship twice. */
export const MAX_CLIENT_IDS = 15_000

const orNone = (ids: Id[]): Id[] => (ids.length > 0 ? [...ids] : [NO_ID])

/** Alternatives matching a ticket of the agent's teams, or a team-less one. */
const inTeams = (path: string, teamIds: Id[]): Where[] => [
  { [path]: { in: orNone(teamIds) } },
  { [path]: { exists: false } },
]

/** Tickets of the agent's teams, plus team-less ones. */
export async function agentTicketWhere(req: ScopeReq, slugs: CollectionSlugs): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  return { or: inTeams('team', await resolveAgentTeamIds(req, slugs)) }
}

/**
 * Records attached to a ticket through `field`. With `allowUnlinked`, records
 * that carry no ticket at all stay visible.
 */
export async function agentLinkedWhere(
  req: ScopeReq,
  slugs: CollectionSlugs,
  { field = 'ticket', allowUnlinked = false }: { field?: string; allowUnlinked?: boolean } = {},
): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const visible = inTeams(`${field}.team`, await resolveAgentTeamIds(req, slugs))
  return { or: allowUnlinked ? [{ [field]: { exists: false } }, ...visible] : visible }
}

/** One column of the tickets outside the agent's scope, without duplicates. */
function hiddenTicketValues(
  req: ScopeReq,
  slugs: CollectionSlugs,
  column: 'ticketNumber' | 'chatSession' | 'client',
): Promise<Id[]> {
  return once(req, `hidden:${column}`, async () => {
    const teamIds = await resolveAgentTeamIds(req, slugs)
    const rows = await readRows<Record<string, Id | null | undefined>>(
      req,
      slugs.tickets,
      {
        and: [
          { team: { exists: true } },
          { team: { not_in: orNone(teamIds) } },
          { [column]: { exists: true } },
        ],
      },
      { [column]: true },
    )
    return [...new Set(rows.flatMap((row) => row[column] ?? []).filter((value) => value !== ''))]
  })
}

/** Records that reference a ticket by its number rather than by relationship. */
export async function agentTicketNumberWhere(req: ScopeReq, slugs: CollectionSlugs): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const numbers = await hiddenTicketValues(req, slugs, 'ticketNumber')
  if (numbers.length === 0) return undefined
  const unnumbered: Where = { ticketNumber: { exists: false } }
  if (numbers.length > MAX_BOUND_VALUES) return unnumbered
  return { or: [unnumbered, { ticketNumber: { not_in: [...numbers] } }] }
}

/**
 * Live-chat messages: filtered on their ticket link, and on their session since
 * a ticket can own a whole session without every message carrying the link.
 */
export async function agentChatWhere(req: ScopeReq, slugs: CollectionSlugs): Promise<Where | undefined> {
  const linked = await agentLinkedWhere(req, slugs, { allowUnlinked: true })
  if (!linked) return undefined
  const sessions = await hiddenTicketValues(req, slugs, 'chatSession')
  if (sessions.length === 0) return linked
  if (sessions.length > MAX_BOUND_VALUES) return { ...NOTHING }
  return { and: [linked, { session: { not_in: [...sessions] } }] }
}

/**
 * Satisfaction surveys: a ticket survey carries its ticket, a live-chat one only
 * its session. Past the list limit, the surveys that name a session are left out.
 */
export async function agentSurveyWhere(req: ScopeReq, slugs: CollectionSlugs): Promise<Where | undefined> {
  const linked = await agentLinkedWhere(req, slugs, { allowUnlinked: true })
  if (!linked) return undefined
  const sessions = await hiddenTicketValues(req, slugs, 'chatSession')
  if (sessions.length === 0) return linked
  const noSession: Where = { chatSession: { exists: false } }
  if (sessions.length > MAX_BOUND_VALUES) return { and: [linked, noSession] }
  return { and: [linked, { or: [noSession, { chatSession: { not_in: [...sessions] } }] }] }
}

/**
 * Per-client digests are built from the whole ticket history of a client, so
 * they are only visible when none of that history is outside the agent's scope.
 */
export async function agentClientSummaryWhere(req: ScopeReq, slugs: CollectionSlugs): Promise<Where | undefined> {
  if (!isTeamScopingEnabled()) return undefined
  const clients = await hiddenTicketValues(req, slugs, 'client')
  if (clients.length === 0) return undefined
  if (clients.length > MAX_CLIENT_IDS) return { ...NOTHING }
  return { client: { not_in: [...clients] } }
}

export async function agentCanSeeClientHistory(req: ScopeReq, slugs: CollectionSlugs, clientId: number): Promise<boolean> {
  if (!isTeamScopingEnabled()) return true
  const hidden = await hiddenTicketValues(req, slugs, 'client')
  return !hidden.some((id) => String(id) === String(clientId))
}

export async function agentCanSeeTicket(req: ScopeReq, slugs: CollectionSlugs, ticketId: Id): Promise<boolean> {
  const scope = await agentTicketWhere(req, slugs)
  if (!scope) return true
  const found = await dbCount(req.payload, slugs.tickets, {
    where: { and: [{ id: { equals: ticketId } }, scope] },
    overrideAccess: true,
    // Inside the transaction of a delete: a second connection could not be had.
    req: req.transactionID ? serverReq(req as PayloadRequest) : undefined,
  })
  return found.totalDocs > 0
}

/** Narrows a query with an agent scope; leaves it untouched when there is none. */
export function withScope(where: Where | undefined, scope: Where | undefined): Where | undefined {
  if (!scope) return where
  return where ? { and: [where, scope] } : scope
}
