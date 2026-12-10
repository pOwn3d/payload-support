import type { Endpoint, Payload, PayloadRequest, Where } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { RateLimiter, principalRateKey, type RateLimitStore } from '../utils/rateLimiter'
import { MCP_TOKEN_HEADER, MCP_TOKEN_PATTERN, hashMcpToken } from '../utils/mcpToken'
import { MAX_DRAFT_LENGTH } from '../collections/SupportMcp'
import { dbCreate, dbFind } from '../utils/db'

/**
 * POST /api/support/mcp — server side of the local MCP bridge (PS-002).
 *
 * Body: `{ tool, args }`. Authentication is the `x-support-mcp-token` header
 * only; a session cookie is ignored. Ticket data is read and written with
 * `overrideAccess: false` and the key owner as `user`. The only privileged
 * calls are the key lookup, the owner lookup and the audit write.
 */

export const MCP_MAX_CALLS_PER_MINUTE = 60

const MAX_MESSAGE_LENGTH = 10_000
const STATUSES = ['open', 'waiting_client', 'resolved', 'closed', 'escalated']
const PRIORITIES = ['low', 'normal', 'high', 'urgent']

type Doc = Record<string, unknown> & { id: number | string }
type Agent = Doc & { collection: string }
type Args = Record<string, unknown>

class McpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

// ─── Argument validation ─────────────────────────────────

function optionalString(args: Args, name: string, max: number): string | undefined {
  const value = args[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > max) {
    throw new McpError(`"${name}" must be a string of at most ${max} characters.`, 400)
  }
  return value
}

function optionalChoice(args: Args, name: string, choices: string[]): string | undefined {
  const value = optionalString(args, name, 40)
  if (value !== undefined && !choices.includes(value)) {
    throw new McpError(`"${name}" must be one of: ${choices.join(', ')}.`, 400)
  }
  return value
}

function integer(args: Args, name: string, fallback: number, max: number): number {
  const value = args[name]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new McpError(`"${name}" must be an integer between 1 and ${max}.`, 400)
  }
  return value
}

/** Ticket reference: numeric id, MongoDB id or ticket number. Null if unusable. */
function ticketRef(args: Args): string | null {
  const value = args.ticket
  const text = typeof value === 'number' ? String(value) : value
  return typeof text === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null
}

// ─── Output allow-lists ──────────────────────────────────
// Every response is built field by field: a new collection field stays private
// until it is added here.

function ticketSummary(t: Doc) {
  return {
    id: t.id,
    ticketNumber: t.ticketNumber ?? null,
    subject: t.subject ?? null,
    status: t.status ?? null,
    priority: t.priority ?? null,
    category: t.category ?? null,
    source: t.source ?? null,
    createdAt: t.createdAt ?? null,
    updatedAt: t.updatedAt ?? null,
  }
}

function messageView(m: Doc) {
  const body = typeof m.body === 'string' ? m.body : ''
  return {
    id: m.id,
    authorType: m.authorType ?? null,
    createdAt: m.createdAt ?? null,
    body: body.slice(0, MAX_MESSAGE_LENGTH),
    truncated: body.length > MAX_MESSAGE_LENGTH,
    attachmentCount: Array.isArray(m.attachments) ? m.attachments.length : 0,
  }
}

// ─── Tools ───────────────────────────────────────────────

async function findVisibleTicket(payload: Payload, slugs: CollectionSlugs, user: Agent, args: Args): Promise<Doc> {
  const ref = ticketRef(args)
  if (!ref) throw new McpError('"ticket" must be a ticket id or number.', 400)

  // A JSON number is an id. A string is a ticket number first: with
  // `ticketNumber: { prefix: '' }` ticket numbers are digits only.
  const lookups: Where[] = []
  if (typeof args.ticket !== 'number') lookups.push({ ticketNumber: { equals: ref } })
  if (/^\d+$/.test(ref) || /^[a-f0-9]{24}$/i.test(ref)) lookups.push({ id: { equals: ref } })

  for (const where of lookups) {
    const result = await dbFind<Doc>(payload, slugs.tickets, {
      where,
      limit: 1,
      depth: 0,
      overrideAccess: false,
      user,
    })
    if (result.docs[0]) return result.docs[0]
  }
  // Same answer for "does not exist" and "not yours": no enumeration.
  throw new McpError('Ticket not found.', 404)
}

type Tool = (payload: Payload, slugs: CollectionSlugs, user: Agent, args: Args) => Promise<unknown>

const TOOLS: Record<string, Tool> = {
  async ticket_search(payload, slugs, user, args) {
    const query = optionalString(args, 'query', 200)
    const status = optionalChoice(args, 'status', STATUSES)
    const priority = optionalChoice(args, 'priority', PRIORITIES)
    const and: Where[] = []
    if (query) and.push({ or: [{ subject: { like: query } }, { ticketNumber: { like: query } }] })
    if (status) and.push({ status: { equals: status } })
    if (priority) and.push({ priority: { equals: priority } })

    const result = await dbFind<Doc>(payload, slugs.tickets, {
      ...(and.length ? { where: { and } } : {}),
      limit: integer(args, 'limit', 10, 25),
      page: integer(args, 'page', 1, 10_000),
      sort: '-updatedAt',
      depth: 0,
      overrideAccess: false,
      user,
    })
    return {
      tickets: result.docs.map(ticketSummary),
      total: result.totalDocs,
      page: result.page,
      hasNextPage: result.hasNextPage,
    }
  },

  async ticket_get(payload, slugs, user, args) {
    const ticket = await findVisibleTicket(payload, slugs, user, args)
    let client: { name: string; company: unknown } | null = null
    const clientId = ticket.client as number | string | undefined
    if (clientId !== undefined && clientId !== null) {
      const found = await dbFind<Doc>(payload, slugs.supportClients, {
        where: { id: { equals: clientId } },
        limit: 1,
        depth: 0,
        overrideAccess: false,
        user,
      })
      const doc = found.docs[0]
      // Name and company only: no address, phone or internal note.
      if (doc) {
        client = {
          name: [doc.firstName, doc.lastName].filter(Boolean).join(' '),
          company: doc.company ?? null,
        }
      }
    }
    return {
      ticket: {
        ...ticketSummary(ticket),
        client,
        firstResponseAt: ticket.firstResponseAt ?? null,
        lastClientMessageAt: ticket.lastClientMessageAt ?? null,
        resolvedAt: ticket.resolvedAt ?? null,
      },
    }
  },

  async ticket_messages_list(payload, slugs, user, args) {
    // Resolve the ticket first: its access rules carry the team scope.
    const ticket = await findVisibleTicket(payload, slugs, user, args)
    const result = await dbFind<Doc>(payload, slugs.ticketMessages, {
      where: {
        and: [
          { ticket: { equals: ticket.id } },
          // Internal notes stay out: a draft written from them could leak them.
          { isInternal: { not_equals: true } },
          { deletedAt: { exists: false } },
          { or: [{ scheduledAt: { exists: false } }, { scheduledSent: { equals: true } }] },
        ],
      },
      limit: integer(args, 'limit', 20, 50),
      page: integer(args, 'page', 1, 10_000),
      sort: '-createdAt',
      depth: 0,
      overrideAccess: false,
      user,
    })
    return {
      ticket: { id: ticket.id, ticketNumber: ticket.ticketNumber ?? null },
      // Page 1 holds the latest messages, oldest first within the page.
      messages: result.docs.map(messageView).reverse(),
      total: result.totalDocs,
      page: result.page,
      hasNextPage: result.hasNextPage,
    }
  },

  async ticket_reply_draft(payload, slugs, user, args) {
    const body = optionalString(args, 'body', MAX_DRAFT_LENGTH)?.trim()
    if (!body) throw new McpError('"body" is required.', 400)
    const ticket = await findVisibleTicket(payload, slugs, user, args)
    const draft = await dbCreate<Doc>(payload, slugs.replyDrafts, {
      data: { ticket: ticket.id, body },
      depth: 0,
      overrideAccess: false,
      user,
    })
    return {
      draftId: draft.id,
      ticket: { id: ticket.id, ticketNumber: ticket.ticketNumber ?? null },
      sent: false,
      reviewPath: `/admin/collections/${slugs.replyDrafts}/${draft.id}`,
    }
  },
}

// ─── Authentication ──────────────────────────────────────

async function authenticate(
  req: PayloadRequest,
  slugs: CollectionSlugs,
): Promise<{ keyId: number | string; user: Agent } | null> {
  const token = req.headers.get(MCP_TOKEN_HEADER)
  if (!token || !MCP_TOKEN_PATTERN.test(token)) return null

  const keys = await dbFind<Doc>(req.payload, slugs.mcpKeys, {
    where: { tokenHash: { equals: hashMcpToken(token) } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const key = keys.docs[0]
  const userId = key?.user as number | string | undefined | null
  if (!key || userId === undefined || userId === null) return null

  // `find`, not `findByID`: a deleted owner is an empty result, while a database
  // failure stays an error instead of passing for a bad key.
  const users = await dbFind<Doc>(req.payload, slugs.users, {
    where: { id: { equals: userId } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const user = users.docs[0]
  return user ? { keyId: key.id, user: { ...user, collection: slugs.users } } : null
}

// ─── Endpoint ────────────────────────────────────────────

const NO_STORE = { 'Cache-Control': 'no-store' }

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE })
}

export function createMcpEndpoint(slugs: CollectionSlugs, store?: RateLimitStore): Endpoint {
  const limiter = new RateLimiter(60_000, MCP_MAX_CALLS_PER_MINUTE, store, 'mcp')

  return {
    path: '/support/mcp',
    method: 'post',
    handler: async (req) => {
      try {
        const principal = await authenticate(req, slugs)
        if (!principal) {
          req.payload.logger.warn('[support:mcp] Refused a call without a valid access key.')
          return reply({ error: 'Invalid or revoked MCP access key.' }, 401)
        }
        const { user, keyId } = principal

        const body = (await req.json?.().catch(() => null)) as { tool?: unknown; args?: unknown } | null
        const name = typeof body?.tool === 'string' && Object.hasOwn(TOOLS, body.tool) ? body.tool : null
        const args = body?.args && typeof body.args === 'object' ? (body.args as Args) : {}
        const limited = await limiter.check(principalRateKey(user), req)

        // Written before the tool runs: if the journal is unavailable, the call
        // fails and no data leaves.
        await dbCreate(req.payload, slugs.mcpAuditLogs, {
          data: {
            tool: name ?? 'unknown',
            ticketRef: ticketRef(args),
            userId: String(user.id),
            userEmail: typeof user.email === 'string' ? user.email : null,
            keyId: String(keyId),
            outcome: limited ? 'rate_limited' : name ? 'accepted' : 'rejected',
          },
          overrideAccess: true,
        })

        if (limited) return reply({ error: 'Rate limit exceeded. Retry in a minute.' }, 429)
        if (!name) return reply({ error: 'Unknown tool.' }, 400)

        return reply(await TOOLS[name](req.payload, slugs, user, args))
      } catch (error) {
        if (error instanceof McpError) return reply({ error: error.message }, error.status)
        req.payload.logger.error({ err: error, msg: '[support:mcp] Call failed' })
        return reply({ error: 'Internal server error' }, 500)
      }
    },
  }
}
