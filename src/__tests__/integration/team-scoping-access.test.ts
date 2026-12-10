import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { handleEndpoints, type Endpoint, type Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { resolveSlugs } from '../../utils/slugs'
import { createSearchEndpoint } from '../../endpoints/search'
import { createExportCsvEndpoint } from '../../endpoints/export-csv'
import { createBillingEndpoint } from '../../endpoints/billing'
import { createInvoiceEndpoint } from '../../endpoints/invoice'
import { createSlaCheckEndpoint } from '../../endpoints/sla-check'
import { createEscalateEndpoint } from '../../endpoints/escalate'
import { createTicketSynthesisEndpoint } from '../../endpoints/ticket-synthesis'
import { createAiAgentEndpoint } from '../../endpoints/ai-agent'
import { createTicketTitleEndpoint } from '../../endpoints/capabilities'
import { createClientIntelligenceEndpoint } from '../../endpoints/client-intelligence'
import { createTransferTicketEndpoint } from '../../endpoints/transfer-ticket'
import { createInviteCollaboratorEndpoint } from '../../endpoints/invite-collaborator'
import { createSplitTicketEndpoint } from '../../endpoints/split-ticket'
import { createMergeTicketsEndpoint } from '../../endpoints/merge-tickets'
import { createAdminChatGetEndpoint } from '../../endpoints/admin-chat'
import { createAdminChatStreamEndpoint } from '../../endpoints/admin-chat-stream'
import { createMarkReadEndpoint } from '../../endpoints/mark-read'
import { MAX_BOUND_VALUES, MAX_CLIENT_IDS, agentChatWhere, agentClientSummaryWhere, agentTicketNumberWhere } from '../../utils/teamAccess'

const PW = 'test-pw-12345'
const slugs = resolveSlugs()
const TERM = 'zebracorn'

type Id = number | string
type Row = Record<string, unknown> & { id: Id }

let payload: Payload
let previousScoping: string | undefined
let agentA: Row
let agentB: Row
let lonely: Row
let teamA: Row
let clientA: Row
let clientB: Row
const tickets = {} as Record<'a' | 'b' | 'none', Row>
const messages = {} as Record<'a' | 'b' | 'none', Row>

const create = async (collection: string, data: Record<string, unknown>): Promise<Row> =>
  (await payload.create({ collection: collection as never, data: data as never, overrideAccess: true })) as unknown as Row

const asUser = (user: Row) => ({ ...user, collection: 'users' })

/** Reads a collection through its access rules, as the REST and GraphQL APIs do. */
const readAs = async (user: Row, collection: string): Promise<Row[]> =>
  (await payload.find({
    collection: collection as never,
    overrideAccess: false,
    user: asUser(user) as never,
    limit: 200,
    depth: 0,
  })).docs as unknown as Row[]

const ticketsOf = (rows: Row[], field = 'ticket') => rows.map((r) => String(r[field] ?? '')).sort()
const ids = (...keys: Array<'a' | 'b' | 'none'>) => keys.map((k) => String(tickets[k].id)).sort()

const call = (
  endpoint: Endpoint,
  user: Row,
  options: { query?: string; body?: unknown; id?: Id; signal?: AbortSignal } = {},
): Promise<Response> =>
  endpoint.handler({
    payload,
    user: asUser(user),
    url: `https://acme.tld/api${endpoint.path}${options.query ?? ''}`,
    json: async () => options.body ?? {},
    routeParams: options.id === undefined ? {} : { id: String(options.id) },
    headers: new Headers(),
    signal: options.signal,
  } as never) as Promise<Response>

beforeAll(async () => {
  previousScoping = process.env.SUPPORT_TEAM_SCOPING
  process.env.SUPPORT_TEAM_SCOPING = '1'
  payload = await buildTestPayload({ features: { chat: true, pendingEmails: true } })

  agentA = await create('users', { email: 'scope-a@example.com', password: PW })
  agentB = await create('users', { email: 'scope-b@example.com', password: PW })
  lonely = await create('users', { email: 'scope-lonely@example.com', password: PW })
  teamA = await create('support-teams', { name: 'Scope A', members: [agentA.id] })
  const teamB = await create('support-teams', { name: 'Scope B', members: [agentB.id] })
  const client = (name: string) =>
    create('support-clients', { email: `${name}@example.com`, password: PW, firstName: name, lastName: 'L', company: name })
  clientA = await client('scope-client-a')
  clientB = await client('scope-client-b')

  const owners = { a: [clientA, teamA.id], b: [clientB, teamB.id], none: [clientA, undefined] } as const
  for (const key of ['a', 'b', 'none'] as const) {
    const [owner, team] = owners[key]
    tickets[key] = await create('tickets', {
      subject: `${TERM} subject ${key}`,
      client: (owner as Row).id,
      status: 'open',
      priority: 'normal',
      billable: true,
      chatSession: `session-${key}`,
      slaResolutionDue: new Date(Date.now() - 3_600_000).toISOString(),
      ...(team ? { team } : {}),
    })
    messages[key] = await create('ticket-messages', {
      ticket: tickets[key].id,
      body: `${TERM} message ${key}`,
      authorType: 'client',
      authorClient: (owner as Row).id,
      skipNotification: true,
    })
    await create('time-entries', { ticket: tickets[key].id, duration: 10, description: `work ${key}`, date: new Date().toISOString() })
    await create('ticket-activity-log', { ticket: tickets[key].id, action: 'note', detail: `log ${key}`, actorType: 'system' })
    await create('satisfaction-surveys', { source: 'ticket', ticket: tickets[key].id, client: (owner as Row).id, rating: 4 })
    await create('ticket-feedback', { ticket: tickets[key].id, client: (owner as Row).id, rating: 4, submittedFrom: 'portal' })
    await create('notification-queue', { ticket: tickets[key].id, client: (owner as Row).id, title: `queued ${key}` })
    // Not linked to the ticket by id, only by the chat session of that ticket.
    await create('chat-messages', { session: `session-${key}`, client: (owner as Row).id, senderType: 'client', message: `chat ${key}` })
    await create('email-logs', { status: 'success', subject: `log ${key}`, ticketNumber: tickets[key].ticketNumber })
    await create('pending-emails', {
      senderEmail: 'sender@example.com',
      subject: `pending ${key}`,
      body: 'x',
      status: 'processed',
      processedTicket: tickets[key].id,
    })
  }
  await create('chat-messages', { session: 'session-free', client: clientA.id, senderType: 'client', message: 'chat free' })
  await create('client-summaries', { client: clientA.id, summary: 'summary a', generatedAt: new Date().toISOString() })
  await create('client-summaries', { client: clientB.id, summary: 'summary b', generatedAt: new Date().toISOString() })
}, 120_000)

afterAll(() => {
  if (previousScoping === undefined) delete process.env.SUPPORT_TEAM_SCOPING
  else process.env.SUPPORT_TEAM_SCOPING = previousScoping
})

describe('message access follows team scoping', () => {
  it('shows an agent the messages of their teams and of team-less tickets', async () => {
    expect(ticketsOf(await readAs(agentA, 'ticket-messages'))).toEqual(ids('a', 'none'))
    expect(ticketsOf(await readAs(agentB, 'ticket-messages'))).toEqual(ids('b', 'none'))
  })

  it('limits an agent without a team to team-less tickets', async () => {
    expect(ticketsOf(await readAs(lonely, 'ticket-messages'))).toEqual(ids('none'))
  })

  it('shows no message at all to an agent without a team when every ticket has one', async () => {
    await payload.update({ collection: 'tickets', id: tickets.none.id, data: { team: teamA.id } as never, overrideAccess: true })
    try {
      expect(await readAs(lonely, 'ticket-messages')).toEqual([])
    } finally {
      await payload.update({ collection: 'tickets', id: tickets.none.id, data: { team: null } as never, overrideAccess: true })
    }
  })
})

describe('ticket-linked collections follow team scoping', () => {
  it.each([
    ['time-entries', 'ticket'],
    ['ticket-activity-log', 'ticket'],
    ['satisfaction-surveys', 'ticket'],
    ['ticket-feedback', 'ticket'],
    ['notification-queue', 'ticket'],
    ['pending-emails', 'processedTicket'],
  ])('%s', async (collection, field) => {
    const seen = new Set(ticketsOf(await readAs(agentA, collection), field))
    expect([...seen].sort()).toEqual(ids('a', 'none'))
  })

  it('email-logs', async () => {
    const subjects = (await readAs(agentA, 'email-logs')).map((r) => r.subject)
    expect(subjects).toContain('log a')
    expect(subjects).not.toContain('log b')
  })

  it('chat-messages, including sessions attached to a ticket', async () => {
    const texts = (await readAs(agentA, 'chat-messages')).map((r) => r.message).sort()
    expect(texts).toEqual(['chat a', 'chat free', 'chat none'])
  })

  it('satisfaction surveys attached to a chat session', async () => {
    const survey = (key: string) =>
      create('satisfaction-surveys', { source: 'live-chat', chatSession: `session-${key}`, client: clientA.id, rating: 5 })
    const added = [await survey('a'), await survey('b'), await survey('free')]
    try {
      const rows = await readAs(agentA, 'satisfaction-surveys')
      expect(rows.flatMap((r) => r.chatSession ?? []).sort()).toEqual(['session-a', 'session-free'])
      // Ticket surveys carry no session and stay listed.
      expect(ticketsOf(rows.filter((r) => r.source === 'ticket'))).toEqual(ids('a', 'none'))
      await expect(
        payload.delete({ collection: 'satisfaction-surveys', id: added[1].id as number, overrideAccess: false, user: asUser(agentA) as never }),
      ).rejects.toThrow()
    } finally {
      for (const row of added) await payload.delete({ collection: 'satisfaction-surveys', id: row.id as number, overrideAccess: true })
    }
  })

  it('client-summaries', async () => {
    expect((await readAs(agentA, 'client-summaries')).map((r) => r.summary)).toEqual(['summary a'])
    expect((await readAs(agentB, 'client-summaries')).map((r) => r.summary)).toEqual(['summary b'])
  })
})

describe('plugin endpoints follow team scoping', () => {
  const search = async (user: Row) =>
    (await (await call(createSearchEndpoint(slugs), user, { query: `?q=${TERM}` })).json()) as {
      tickets: Array<{ id: Id }>
      messages: Array<{ ticketId: Id }>
    }

  it('search returns no ticket or message outside the agent scope', async () => {
    const result = await search(agentA)
    expect(result.tickets.map((t) => String(t.id)).sort()).toEqual(ids('a', 'none'))
    expect(result.messages.map((m) => String(m.ticketId)).sort()).toEqual(ids('a', 'none'))
  })

  const period = () => `?from=2000-01-01&to=2999-01-01`

  it.each([
    ['export-csv', () => createExportCsvEndpoint(slugs), () => ''],
    ['billing', () => createBillingEndpoint(slugs), period],
    ['invoice', () => createInvoiceEndpoint(slugs), period],
    ['sla-check', () => createSlaCheckEndpoint(slugs), () => ''],
  ])('%s lists only visible tickets', async (_name, endpoint, query) => {
    const response = await call(endpoint(), agentA, { query: query() })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain(`${TERM} subject a`)
    expect(text).toContain(`${TERM} subject none`)
    expect(text).not.toContain(`${TERM} subject b`)
  })

  it('answers "not found" on ticket actions outside the agent scope', async () => {
    const hidden = tickets.b.id
    const generate = async () => 'generated'
    const responses = await Promise.all([
      call(createEscalateEndpoint(slugs), agentA, { id: hidden }),
      call(createTicketSynthesisEndpoint(slugs, { generate } as never), agentA, { query: `?ticketId=${hidden}` }),
      call(createTicketTitleEndpoint(slugs, { generate }), agentA, { query: `?ticketId=${hidden}` }),
      call(createAiAgentEndpoint(slugs), agentA, { body: { ticketId: hidden } }),
      call(createTransferTicketEndpoint(slugs), agentA, { id: hidden, body: { email: 'out@example.com' } }),
      call(createInviteCollaboratorEndpoint(slugs), agentA, { id: hidden, body: { email: 'out@example.com' } }),
      call(createSplitTicketEndpoint(slugs), agentA, { body: { messageId: messages.b.id } }),
      call(createMergeTicketsEndpoint(slugs), agentA, { body: { sourceTicketId: hidden, targetTicketId: tickets.a.id } }),
      call(createMergeTicketsEndpoint(slugs), agentA, { body: { sourceTicketId: tickets.a.id, targetTicketId: hidden } }),
      call(createClientIntelligenceEndpoint(slugs)[0], agentA, { query: `?clientId=${clientB.id}` }),
      call(createClientIntelligenceEndpoint(slugs)[1], agentA, { body: { clientId: clientB.id } }),
    ])
    expect(responses.map((r) => r.status)).toEqual(responses.map(() => 404))
  })

  const otherSpellings = (id: Id) => [`0${id}`, `${id}.0`, ` ${id}`, `${id}e0`, `0x${Number(id).toString(16)}`]

  it('accepts a client id written as a plain integer only', async () => {
    const [read, refresh] = createClientIntelligenceEndpoint(slugs)
    for (const spelling of otherSpellings(clientB.id)) {
      const got = await call(read, agentA, { query: `?clientId=${encodeURIComponent(spelling)}` })
      const posted = await call(refresh, agentA, { body: { clientId: spelling } })
      expect([spelling, got.status, posted.status]).toEqual([spelling, 400, 400])
    }
    for (const value of [[clientB.id], { id: clientB.id }, true, -1, 1.5]) {
      const posted = await call(refresh, agentA, { body: { clientId: value } })
      expect([value, posted.status]).toEqual([value, 400])
    }
    // The plain form still reaches the guard, as a number or as a string.
    for (const value of [clientB.id, String(clientB.id)]) {
      expect((await call(refresh, agentA, { body: { clientId: value } })).status).toBe(404)
    }
  })

  it('refuses to merge a ticket into itself, however its id is written', async () => {
    const response = await call(createMergeTicketsEndpoint(slugs), agentA, {
      body: { sourceTicketId: `0${tickets.a.id}`, targetTicketId: tickets.a.id },
    })
    expect(response.status).toBe(400)
  })

  it('keeps those actions available on a visible ticket', async () => {
    const escalated = await call(createEscalateEndpoint(slugs), agentB, { id: tickets.b.id })
    expect(escalated.status).toBe(200)
    const summary = await call(createClientIntelligenceEndpoint(slugs)[0], agentB, { query: `?clientId=${clientB.id}` })
    expect(summary.status).toBe(200)
  })

  it('keeps the team on a ticket split from a team ticket', async () => {
    const response = await call(createSplitTicketEndpoint(slugs), agentA, { body: { messageId: messages.a.id } })
    const { ticketId } = (await response.json()) as { ticketId: Id }
    const split = (await payload.findByID({ collection: 'tickets', id: ticketId as number, depth: 0, overrideAccess: true })) as unknown as Row
    expect(String(split.team)).toBe(String(teamA.id))
  })

  it('serves only visible chat sessions', async () => {
    const endpoint = createAdminChatGetEndpoint(slugs)
    const list = await (await call(endpoint, agentA)).text()
    expect(list).toContain('chat a')
    expect(list).not.toContain('chat b')
    const session = await (await call(endpoint, agentA, { query: '?session=session-b' })).json()
    expect(session.messages).toEqual([])
  })

  it('streams only visible chat sessions', async () => {
    const abort = new AbortController()
    const response = await call(createAdminChatStreamEndpoint(slugs), agentA, { signal: abort.signal })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    while (!received.includes('"type":"sessions"')) {
      const { value, done } = await reader.read()
      if (done) break
      received += decoder.decode(value)
    }
    abort.abort()
    expect(received).toContain('chat a')
    expect(received).not.toContain('chat b')
  }, 20_000)
})

describe('chat session stream', () => {
  it('pushes new messages of visible sessions only', async () => {
    const open = async (session: string) => {
      const abort = new AbortController()
      const response = await call(createAdminChatStreamEndpoint(slugs), agentA, { query: `?session=${session}`, signal: abort.signal })
      return { abort, reader: response.body!.getReader() }
    }
    const hidden = await open('session-b')
    const visible = await open('session-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await create('chat-messages', { session: 'session-b', client: clientB.id, senderType: 'client', message: 'later b' })
    await create('chat-messages', { session: 'session-a', client: clientA.id, senderType: 'client', message: 'later a' })

    const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) => {
      let received = ''
      while (!received.includes(marker)) {
        const { value, done } = await reader.read()
        if (done) break
        received += new TextDecoder().decode(value)
      }
      return received
    }
    expect(await readUntil(visible.reader, 'later a')).toContain('later a')
    // Both streams poll on the same period: by now the hidden one has polled too.
    hidden.abort.abort()
    visible.abort.abort()
    expect(await readUntil(hidden.reader, 'later b')).not.toContain('later b')
  }, 20_000)
})

describe('writes outside the scope are refused', () => {
  it('applies to reading by id, updating and deleting', async () => {
    const options = { id: messages.b.id as number, overrideAccess: false, user: asUser(agentA) as never }
    await expect(payload.findByID({ collection: 'ticket-messages', ...options })).rejects.toThrow()
    await expect(payload.update({ collection: 'ticket-messages', data: {}, ...options })).rejects.toThrow()
    await expect(payload.delete({ collection: 'ticket-messages', ...options })).rejects.toThrow()
    const ticketOptions = { id: tickets.b.id as number, overrideAccess: false, user: asUser(agentA) as never }
    await expect(payload.update({ collection: 'tickets', data: {}, ...ticketOptions })).rejects.toThrow()
    await expect(payload.delete({ collection: 'tickets', ...ticketOptions })).rejects.toThrow()
    // A refused delete leaves the ticket and everything attached to it in place.
    const left = await payload.count({ collection: 'ticket-messages', where: { ticket: { equals: tickets.b.id } }, overrideAccess: true })
    expect(left.totalDocs).toBe(1)
  })

  it.each([
    ['time-entries', 'description', 'work b'],
    ['ticket-activity-log', 'detail', 'log b'],
    ['satisfaction-surveys', 'ticket', 'b'],
    ['ticket-feedback', 'ticket', 'b'],
    ['notification-queue', 'title', 'queued b'],
    ['pending-emails', 'subject', 'pending b'],
    ['email-logs', 'subject', 'log b'],
    ['chat-messages', 'message', 'chat b'],
    ['client-summaries', 'summary', 'summary b'],
  ])('%s cannot be deleted from outside the scope', async (collection, field, value) => {
    const where = { [field]: { equals: field === 'ticket' ? tickets.b.id : value } }
    const find = async () =>
      (await payload.find({ collection: collection as never, where, depth: 0, overrideAccess: true })).docs as unknown as Row[]
    const [hidden] = await find()
    await expect(
      payload.delete({ collection: collection as never, id: hidden.id as number, overrideAccess: false, user: asUser(agentA) as never }),
    ).rejects.toThrow()
    expect(await find()).toHaveLength(1)
  })
})

describe('nested ticket filter', () => {
  const find = (collection: string, where: Record<string, unknown>) =>
    payload.find({ collection: collection as never, where: where as never, overrideAccess: false, user: asUser(agentA) as never, depth: 0 })

  it('is not widened by a caller filter on the same relationship', async () => {
    const hidden = await find('ticket-messages', { 'ticket.subject': { equals: `${TERM} subject b` } })
    expect(hidden.docs).toEqual([])
    const visible = await find('ticket-messages', { 'ticket.subject': { equals: `${TERM} subject a` } })
    expect(visible.totalDocs).toBeGreaterThan(0)
    expect([...new Set(ticketsOf(visible.docs as unknown as Row[]))]).toEqual(ids('a'))
  })

  it('counts and paginates visible records only', async () => {
    // Ground truth read without access rules: every message but the other team's.
    const expected = (await payload.count({ collection: 'ticket-messages', where: { ticket: { not_equals: tickets.b.id } }, overrideAccess: true })).totalDocs
    const user = asUser(agentA) as never
    const page = await payload.find({ collection: 'ticket-messages', overrideAccess: false, user, limit: 1, page: 2, depth: 0 })
    expect(page.docs).toHaveLength(1)
    expect(page.totalDocs).toBe(expected)
    const count = await payload.count({ collection: 'ticket-messages', overrideAccess: false, user })
    expect(count.totalDocs).toBe(expected)
  })

  it('applies to bulk updates and deletes', async () => {
    const where = { ticket: { equals: tickets.b.id } }
    const options = { collection: 'time-entries' as const, where, overrideAccess: false, user: asUser(agentA) as never }
    expect((await payload.update({ ...options, data: { description: 'changed' } })).docs).toEqual([])
    expect((await payload.delete(options)).docs).toEqual([])
    const left = await payload.find({ collection: 'time-entries', where, overrideAccess: true })
    expect(left.docs.map((d) => (d as unknown as Row).description)).toEqual(['work b'])
  })

  it('keeps records that carry no ticket visible', async () => {
    const queued = await create('notification-queue', { client: clientB.id, title: 'no ticket' })
    const pending = await create('pending-emails', { senderEmail: 'free@example.com', subject: 'no ticket', body: 'x', status: 'pending' })
    try {
      expect((await readAs(lonely, 'notification-queue')).map((r) => r.title)).toContain('no ticket')
      expect((await readAs(lonely, 'pending-emails')).map((r) => r.subject)).toContain('no ticket')
    } finally {
      await payload.delete({ collection: 'notification-queue', id: queued.id as number, overrideAccess: true })
      await payload.delete({ collection: 'pending-emails', id: pending.id as number, overrideAccess: true })
    }
  })
})

describe('scope resolution cost', () => {
  it('resolves the scope once per request, whatever the number of access rules', async () => {
    const { token } = await payload.login({ collection: 'users', data: { email: 'scope-a@example.com', password: PW } })
    const find = vi.spyOn(payload.db, 'find')
    const operation = vi.spyOn(payload, 'find')
    try {
      const response = await handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/access', { headers: { Authorization: `JWT ${token}` } }),
      })
      expect(response.status).toBe(200)
      const reads = (slug: string) => find.mock.calls.filter(([args]) => args.collection === slug).length
      expect(reads('support-teams')).toBe(1)
      // One narrow read each for ticket numbers, chat sessions and clients.
      expect(reads('tickets')).toBe(3)
      // None of them goes through the collection operation and its hooks.
      const hooked = operation.mock.calls.map(([args]) => String(args.collection))
      expect(hooked).not.toContain('tickets')
      expect(hooked).not.toContain('support-teams')
    } finally {
      find.mockRestore()
      operation.mockRestore()
    }
  })

  it('shows nothing rather than failing when an id list is too long to be bound', async () => {
    const rows = Array.from({ length: MAX_BOUND_VALUES + 1 }, (_, i) => ({
      id: i, ticketNumber: `N-${i}`, chatSession: `s-${i}`, client: i,
    }))
    const req = () => ({
      user: { id: 1, collection: 'users' },
      payload: {
        db: { find: async ({ collection }: { collection: string }) => ({ docs: collection === 'tickets' ? rows : [] }) },
      },
    }) as never
    expect(await agentTicketNumberWhere(req(), slugs)).toEqual({ ticketNumber: { exists: false } })
    expect(await agentClientSummaryWhere(req(), slugs)).toEqual({ id: { equals: -1 } })
    const chat = await agentChatWhere(req(), slugs)
    expect(chat).toEqual({ id: { equals: -1 } })
  })

  // Real access rules and real SQL; only the list of hidden values is simulated.
  it.each([
    ['client-summaries', MAX_CLIENT_IDS],
    ['client-summaries', MAX_CLIENT_IDS + 1],
    ['client-summaries', 17_000],
    ['email-logs', MAX_BOUND_VALUES],
    ['chat-messages', MAX_BOUND_VALUES],
    ['satisfaction-surveys', MAX_BOUND_VALUES],
    ['satisfaction-surveys', MAX_BOUND_VALUES + 1],
  ])('lists %s with %i hidden values on a real database', async (collection, size) => {
    const rows = Array.from({ length: size }, (_, i) => ({
      id: 1_000_000 + i, ticketNumber: `N-${i}`, chatSession: `s-${i}`, client: 1_000_000 + i,
    }))
    const real = payload.db.find.bind(payload.db)
    const spy = vi.spyOn(payload.db, 'find').mockImplementation((async (args: { collection: string; select?: Record<string, true> }) =>
      args.collection === 'tickets' && (args.select?.ticketNumber || args.select?.chatSession || args.select?.client)
        ? { docs: rows }
        : real(args as never)) as never)
    try {
      const page = await payload.find({ collection: collection as never, overrideAccess: false, user: asUser(agentA) as never, depth: 0 })
      // None of the simulated values matches a stored row, so only the cap can empty the list.
      if (collection === 'client-summaries' && size > MAX_CLIENT_IDS) expect(page.totalDocs).toBe(0)
      else expect(page.totalDocs).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  }, 60_000)

  it('reads the scope again on every poll of an open stream', async () => {
    const abort = new AbortController()
    const response = await call(createAdminChatStreamEndpoint(slugs), agentA, { query: '?session=session-none', signal: abort.signal })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const readUntil = async (marker: string) => {
      while (!received.includes(marker)) {
        const { value, done } = await reader.read()
        if (done) break
        received += decoder.decode(value)
      }
    }
    const say = (message: string) =>
      create('chat-messages', { session: 'session-none', client: clientA.id, senderType: 'client', message })
    const teamB = (await payload.find({ collection: 'support-teams', where: { name: { equals: 'Scope B' } }, overrideAccess: true })).docs[0]
    const moveTo = (team: Id | null) =>
      payload.update({ collection: 'tickets', id: tickets.none.id as number, data: { team } as never, overrideAccess: true })

    await new Promise((resolve) => setTimeout(resolve, 20))
    await say('before the move')
    await readUntil('before the move')
    try {
      await moveTo(teamB.id)
      await say('after the move')
      await new Promise((resolve) => setTimeout(resolve, 4500))
      abort.abort()
      await readUntil('after the move')
      expect(received).toContain('before the move')
      expect(received).not.toContain('after the move')
    } finally {
      abort.abort()
      await moveTo(null)
    }
  }, 20_000)
})

describe('team scoping disabled', () => {
  beforeAll(() => {
    delete process.env.SUPPORT_TEAM_SCOPING
  })
  afterAll(() => {
    process.env.SUPPORT_TEAM_SCOPING = '1'
  })

  it('keeps every agent able to read every message', async () => {
    const seen = new Set(ticketsOf(await readAs(lonely, 'ticket-messages')))
    for (const id of ids('a', 'b', 'none')) expect(seen).toContain(id)
  })

  it('keeps the search unfiltered', async () => {
    const response = await call(createSearchEndpoint(slugs), lonely, { query: `?q=${TERM}%20message%20b` })
    const result = (await response.json()) as { messages: Array<{ ticketId: Id }> }
    expect(result.messages.map((m) => String(m.ticketId))).toContain(String(tickets.b.id))
  })

  it('splits a ticket without carrying its team over, as before', async () => {
    const source = await create('tickets', { subject: 'split source', client: clientA.id, team: teamA.id, status: 'open', priority: 'normal' })
    const message = await create('ticket-messages', {
      ticket: source.id, body: 'to split off', authorType: 'client', authorClient: clientA.id, skipNotification: true,
    })
    const response = await call(createSplitTicketEndpoint(slugs), agentA, { body: { messageId: message.id } })
    expect(response.status).toBe(200)
    const { ticketId } = (await response.json()) as { ticketId: Id }
    const split = (await payload.findByID({ collection: 'tickets', id: ticketId as number, depth: 0, overrideAccess: true })) as unknown as Row
    expect(split.team ?? null).toBeNull()
  })
})

describe('team scoping of the read marker', () => {
  it('lets an agent mark only the tickets in their scope', async () => {
    const endpoint = createMarkReadEndpoint(slugs)

    expect((await call(endpoint, agentA, { body: { ticketId: tickets.b.id } })).status).toBe(404)
    expect((await call(endpoint, agentA, { body: { ticketId: tickets.a.id } })).status).toBe(200)
  })
})
