/**
 * What a portal client can read and write, driven through the REST API.
 */
import Module from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { handleEndpoints, type Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { resolveSlugs } from '../../utils/slugs'
import { generateTicketSynthesis } from '../../utils/generateTicketSynthesis'
import { runAiAgent } from '../../utils/aiAgent'
import { invalidateSupportSettingsCache } from '../../utils/readSettings'

const PW = 'test-pw-12345'
const slugs = resolveSlugs()
const CRON = 'test-cron-secret'

type Id = number | string
type Row = Record<string, unknown> & { id: Id }

let payload: Payload
let agent: Row
let owner: Row
let other: Row
let helper: Row // invited on the owner's ticket as collaborator
let viewer: Row // invited on the owner's ticket as viewer
let ownerTicket: Row
let otherTicket: Row
const tokens: Record<string, string> = {}
const previousCron = process.env.CRON_SECRET

const create = async (collection: string, data: Record<string, unknown>): Promise<Row> =>
  (await payload.create({ collection: collection as never, data: data as never, overrideAccess: true })) as unknown as Row
const read = async (collection: string, id: Id): Promise<Row> =>
  (await payload.findByID({ collection: collection as never, id, depth: 0, overrideAccess: true })) as unknown as Row

const rest = async (
  method: string,
  path: string,
  options: { as?: Row; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string; json: any }> => {
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost/api${path}`, {
      method,
      headers: {
        ...(options.as ? { Authorization: `JWT ${tokens[String(options.as.email)]}` } : {}),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  })
  const text = await response.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* CSV */ }
  return { status: response.status, text, json }
}

const login = async (collection: string, user: Row) => {
  const result = await payload.login({ collection: collection as never, data: { email: String(user.email), password: PW } })
  tokens[String(user.email)] = result.token!
}

const mails = () => {
  const sent: Array<{ to?: unknown; cc?: unknown; bcc?: unknown; subject?: string; html?: string }> = []
  const spy = vi.spyOn(payload, 'sendEmail').mockImplementation((async (message: never) => { sent.push(message) }) as never)
  return { sent, restore: () => spy.mockRestore() }
}

beforeAll(async () => {
  process.env.CRON_SECRET = CRON
  payload = await buildTestPayload({ features: { chat: true } })

  agent = await create('users', { email: 'vis-agent@example.com', password: PW, name: 'AGENT-FULL-NAME' })
  const client = (name: string, extra: Record<string, unknown> = {}) =>
    create('support-clients', { email: `${name}@example.com`, password: PW, firstName: name, lastName: 'L', company: name, ...extra })
  owner = await client('vis-owner', { notes: 'TEAM-ONLY-NOTE', opportunities: 'TEAM-ONLY-DEAL', accountManager: agent.id })
  other = await client('vis-other')
  helper = await client('vis-helper')
  viewer = await client('vis-viewer')

  ownerTicket = await create('tickets', { subject: 'Owner subject', client: owner.id, status: 'open' })
  otherTicket = await create('tickets', { subject: 'FOREIGN-SUBJECT', client: other.id, status: 'open' })
  await create('ticket-collaborators', { ticket: ownerTicket.id, client: helper.id, role: 'collaborator', invitedBy: { relationTo: 'users', value: agent.id } })
  await create('ticket-collaborators', { ticket: ownerTicket.id, client: viewer.id, role: 'viewer', invitedBy: { relationTo: 'users', value: agent.id } })

  await login('users', agent)
  for (const user of [owner, other, helper, viewer]) await login('support-clients', user)
}, 90_000)

afterAll(() => {
  if (previousCron === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = previousCron
})

describe('live chat', () => {
  it('does not let a client attach a ticket to a chat line', async () => {
    const posted = await rest('POST', '/chat-messages', {
      as: owner,
      body: { session: 'vis-session', message: 'hello', client: owner.id, senderType: 'client', ticket: otherTicket.id },
    })
    expect(posted.status).toBe(201)
    expect(posted.text).not.toContain('FOREIGN-SUBJECT')
    expect((await read('chat-messages', posted.json.doc.id)).ticket ?? null).toBeNull()

    const history = await rest('GET', '/support/chat?session=vis-session', { as: owner })
    expect(history.status).toBe(200)
    expect(history.text).not.toContain('FOREIGN-SUBJECT')
  }, 60_000)

  it('returns the chat fields only, whatever the stored row links to', async () => {
    await create('chat-messages', { session: 'vis-linked', client: owner.id, senderType: 'agent', agent: agent.id, message: 'reply', ticket: otherTicket.id })

    const history = await rest('GET', '/support/chat?session=vis-linked', { as: owner })
    expect(history.json.messages).toHaveLength(1)
    expect(history.json.messages[0]).toMatchObject({ message: 'reply', senderType: 'agent' })
    expect(history.json.messages[0].ticket).toBeUndefined()
    expect(history.json.messages[0].client).toBeUndefined()
    expect(history.text).not.toContain('FOREIGN-SUBJECT')
    expect(history.text).not.toContain('vis-agent@example.com')
    expect(history.text).not.toContain('sessions')
  }, 60_000)

  it('answers a new session and a sent line with the same reduced rows', async () => {
    const started = await rest('POST', '/support/chat', { as: owner, body: { action: 'start' } })
    expect(started.status).toBe(200)
    const sent = await rest('POST', '/support/chat', { as: owner, body: { action: 'send', session: started.json.session, message: 'line' } })
    expect(sent.status).toBe(200)

    expect(sent.json.message).toMatchObject({ message: 'line', senderType: 'client' })
    for (const row of [started.json.messages[0], sent.json.message]) expect(row.client).toBeUndefined()
    for (const response of [started, sent]) {
      expect(response.text).not.toContain('TEAM-ONLY')
      expect(response.text).not.toContain('vis-agent@example.com')
    }
  }, 60_000)

  it('streams the same reduced rows', async () => {
    await create('chat-messages', { session: 'vis-stream', client: owner.id, senderType: 'system', message: 'start' })
    const abort = new AbortController()
    const response = await handleEndpoints({
      config: payload.config,
      request: new Request('http://localhost/api/support/chat-stream?session=vis-stream', {
        headers: { Authorization: `JWT ${tokens[String(owner.email)]}` },
        signal: abort.signal,
      }),
    })
    const reader = response.body!.getReader()
    await reader.read() // "connected"
    await new Promise((resolve) => setTimeout(resolve, 20))
    await create('chat-messages', { session: 'vis-stream', client: owner.id, senderType: 'agent', agent: agent.id, message: 'streamed', ticket: otherTicket.id })
    const chunk = new TextDecoder().decode((await reader.read()).value)
    abort.abort()

    expect(chunk).toContain('streamed')
    expect(chunk).not.toContain('FOREIGN-SUBJECT')
    expect(chunk).not.toContain('vis-agent@example.com')
  }, 60_000)
})

describe('account responses', () => {
  const teamOnly = (text: string) => {
    expect(text).not.toContain('TEAM-ONLY-NOTE')
    expect(text).not.toContain('TEAM-ONLY-DEAL')
    expect(text).not.toContain('vis-agent@example.com')
  }

  it('keeps team fields out of the portal login response', async () => {
    const response = await rest('POST', '/support/login', { body: { email: owner.email, password: PW } })
    expect(response.status).toBe(200)
    expect(response.json.user.email).toBe(owner.email)
    teamOnly(response.text)
  }, 60_000)

  it('keeps team fields out of the token refresh response', async () => {
    const response = await rest('POST', '/support-clients/refresh-token', { as: owner })
    expect(response.status).toBe(200)
    expect(response.text).not.toContain('TEAM-ONLY-NOTE')
    expect(response.text).not.toContain('TEAM-ONLY-DEAL')
  }, 60_000)

  it('keeps team fields out of the Google sign-in response', async () => {
    const env = { id: process.env.GOOGLE_OAUTH_CLIENT_ID, secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET }
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-id'
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
      String(url).includes('userinfo')
        ? { id: 'google-subject', email: owner.email, verified_email: true }
        : { access_token: 'x' },
    )))
    try {
      const response = await rest('POST', '/support/oauth/google', {
        body: { code: 'c', state: 'state-value' },
        headers: { cookie: 'support-oauth-state=state-value' },
      })
      expect(response.status).toBe(200)
      expect(response.json.user).toMatchObject({ email: owner.email })
      teamOnly(response.text)
    } finally {
      vi.unstubAllGlobals()
      if (env.id === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID
      else process.env.GOOGLE_OAUTH_CLIENT_ID = env.id
      if (env.secret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = env.secret
    }
  }, 60_000)
})

describe('ticket fields', () => {
  const INTERNAL = ['aiSummary', 'aiSummaryStatus', 'aiSummaryGeneratedAt', 'billedAmount', 'flatRateAmount', 'billingType', 'billable']
  let ticket: Row

  beforeAll(async () => {
    ticket = await create('tickets', { subject: 'Billed', client: owner.id, status: 'open' })
    await payload.update({
      collection: 'tickets',
      id: ticket.id,
      data: { aiSummary: 'TEAM-ONLY-SUMMARY', aiSummaryStatus: 'done', aiSummaryGeneratedAt: new Date().toISOString(), billedAmount: 4321, flatRateAmount: 1234, billingType: 'flat', totalTimeMinutes: 30 } as never,
      overrideAccess: true,
    })
  })

  it('hides billing amounts and the AI summary from the client', async () => {
    const response = await rest('GET', `/tickets/${ticket.id}`, { as: owner })
    expect(response.status).toBe(200)
    for (const field of INTERNAL) expect(response.json, field).not.toHaveProperty(field)
    // Shown by the portal on purpose.
    expect(response.json).toMatchObject({ totalTimeMinutes: 30, paymentStatus: 'unpaid' })

    const staff = await rest('GET', `/tickets/${ticket.id}`, { as: agent })
    expect(staff.json).toMatchObject({ aiSummary: 'TEAM-ONLY-SUMMARY', billedAmount: 4321, flatRateAmount: 1234 })
  }, 60_000)

  it('keeps the amounts and clears the summary when the client changes the status', async () => {
    const closed = await rest('PATCH', `/tickets/${ticket.id}`, { as: owner, body: { status: 'resolved' } })
    expect(closed.status).toBe(200)
    expect(closed.text).not.toContain('TEAM-ONLY-SUMMARY')
    expect(await read('tickets', ticket.id)).toMatchObject({ status: 'resolved', billedAmount: 4321, aiSummary: 'TEAM-ONLY-SUMMARY' })

    await rest('PATCH', `/tickets/${ticket.id}`, { as: owner, body: { status: 'open' } })
    const reopened = await read('tickets', ticket.id)
    expect(reopened).toMatchObject({ status: 'open', billedAmount: 4321 })
    expect(reopened.aiSummary ?? null).toBeNull()
  }, 60_000)
})

describe('messages written by a client', () => {
  const forced = { authorType: 'admin', scheduledAt: '2020-01-01T00:00:00.000Z', scheduledSent: false, isInternal: true, skipNotification: true, fromAlias: 'Support' }

  const expectClientMessage = (row: Row) => {
    expect(row).toMatchObject({ authorType: 'client', isInternal: false })
    expect(row.scheduledAt ?? null).toBeNull()
    expect(row.fromAlias ?? null).toBeNull()
    expect(Boolean(row.skipNotification)).toBe(false)
  }

  it('ignores the support-only fields on create and on update, and mails nothing as the team', async () => {
    const mail = mails()
    try {
      const posted = await rest('POST', '/ticket-messages', { as: helper, body: { ticket: ownerTicket.id, body: 'collab text', ...forced } })
      expect(posted.status).toBe(201)
      const id = posted.json.doc.id
      expectClientMessage(await read('ticket-messages', id))

      // Accepted request: the extra fields are dropped, not the whole update.
      const patched = await rest('PATCH', `/ticket-messages/${id}`, { as: helper, body: { ...forced } })
      expect(patched.status).toBe(200)
      expectClientMessage(await read('ticket-messages', id))

      await rest('PATCH', `/ticket-messages/${id}`, { as: helper, body: { ticket: otherTicket.id } })
      expect(String((await read('ticket-messages', id)).ticket)).toBe(String(ownerTicket.id))

      const cron = await rest('POST', '/support/process-scheduled', { headers: { 'x-cron-secret': CRON } })
      expect(cron.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(mail.sent.filter((m) => String(m.to) === String(owner.email) && String(m.subject).startsWith('Re:'))).toEqual([])
    } finally {
      mail.restore()
    }
  }, 60_000)

  it('still lets the author edit and withdraw their message', async () => {
    const posted = await rest('POST', '/ticket-messages', { as: owner, body: { ticket: ownerTicket.id, body: 'first', authorType: 'client' } })
    const id = posted.json.doc.id
    const editedAt = new Date().toISOString()
    expect((await rest('PATCH', `/ticket-messages/${id}`, { as: owner, body: { body: 'second', editedAt } })).status).toBe(200)
    expect(await read('ticket-messages', id)).toMatchObject({ body: 'second', editedAt })

    await rest('PATCH', `/ticket-messages/${id}`, { as: owner, body: { body: '[Message supprimé]', bodyHtml: '', deletedAt: editedAt } })
    expect(await read('ticket-messages', id)).toMatchObject({ body: '[Message supprimé]', deletedAt: editedAt })
  }, 60_000)
})

describe('ratings', () => {
  let resolved: Row
  beforeAll(async () => {
    resolved = await create('tickets', { subject: 'Done', client: owner.id, status: 'resolved' })
    await create('ticket-collaborators', { ticket: resolved.id, client: viewer.id, role: 'viewer', invitedBy: { relationTo: 'users', value: agent.id } })
  })

  it('refuses direct writes to the rating collections', async () => {
    const survey = await rest('POST', '/satisfaction-surveys', { as: other, body: { source: 'ticket', ticket: resolved.id, client: owner.id, rating: 1 } })
    const feedback = await rest('POST', '/ticket-feedback', { as: other, body: { ticket: resolved.id, client: owner.id, rating: 1 } })
    expect(survey.status).toBe(403)
    expect(feedback.status).toBe(403)
  }, 60_000)

  it('only takes a survey from the ticket owner', async () => {
    for (const intruder of [other, viewer]) {
      const refused = await rest('POST', '/support/satisfaction', { as: intruder, body: { ticketId: resolved.id, rating: 1 } })
      expect([403, 404]).toContain(refused.status)
    }
    const accepted = await rest('POST', '/support/satisfaction', { as: owner, body: { ticketId: resolved.id, rating: 5 } })
    expect(accepted.status).toBe(200)
  }, 60_000)
})

describe('content that leaves the admin', () => {
  it('does not send unsent or internal messages in a ticket recap', async () => {
    const ticket = await create('tickets', { subject: 'Recap', client: owner.id, status: 'open' })
    await create('ticket-messages', { ticket: ticket.id, body: 'PUBLIC-LINE', authorType: 'admin', skipNotification: true })
    await create('ticket-messages', { ticket: ticket.id, body: 'PENDING-DRAFT', authorType: 'admin', scheduledAt: '2099-01-01T00:00:00.000Z' })
    await create('ticket-messages', { ticket: ticket.id, body: 'TEAM-ONLY-LINE', authorType: 'admin', isInternal: true })
    const mail = mails()
    try {
      const response = await rest('POST', `/support/tickets/${ticket.id}/transfer`, { as: owner, body: { email: 'out@example.com' } })
      expect(response.status).toBe(200)
      const html = mail.sent.find((m) => m.to === 'out@example.com')!.html!
      expect(html).toContain('PUBLIC-LINE')
      expect(html).not.toContain('PENDING-DRAFT')
      expect(html).not.toContain('TEAM-ONLY-LINE')
    } finally {
      mail.restore()
    }
  }, 60_000)

  it('exports client text as text, never as a spreadsheet formula', async () => {
    const hostile = await create('support-clients', { email: 'vis-cell@example.com', password: PW, firstName: 'C', lastName: 'L', company: '@SUM(1)' })
    for (const subject of ['=1+1', '+2', '-3', '\t=4', 'plain "quoted", subject']) {
      await create('tickets', { subject, client: hostile.id, status: 'open' })
    }
    const response = await rest('GET', '/support/export-csv', { as: agent })
    expect(response.status).toBe(200)
    for (const cell of [`"'=1+1"`, `"'+2"`, `"'-3"`, `"'\t=4"`, `"'@SUM(1)"`, `"plain ""quoted"", subject"`]) {
      expect(response.text).toContain(cell)
    }
  }, 60_000)

  it('gives the synthesis and the AI agent the published messages only', async () => {
    const prompts: string[] = []
    class FakeAnthropic {
      messages = {
        create: async (args: { messages: Array<{ content: string }> }) => {
          prompts.push(args.messages[0].content)
          return { content: [{ type: 'text', text: '{"action":"escalate","reason":"r","confidence":0}' }] }
        },
      }
    }
    const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown }
    const load = loader._load
    loader._load = function (this: unknown, request: string, ...args: unknown[]) {
      return request === '@anthropic-ai/sdk' ? { default: FakeAnthropic } : load.call(this, request, ...args)
    }
    try {
      const ticket = await create('tickets', { subject: 'AI', client: owner.id, status: 'open' })
      await create('ticket-messages', { ticket: ticket.id, body: 'PUBLIC-QUESTION', authorType: 'client' })
      await create('ticket-messages', { ticket: ticket.id, body: 'TEAM-ONLY-REMARK', authorType: 'admin', isInternal: true })

      await generateTicketSynthesis({ payload, slugs, ticketId: ticket.id })
      await runAiAgent(payload, slugs, ticket.id)

      expect(prompts).toHaveLength(2)
      for (const prompt of prompts) {
        expect(prompt).toContain('PUBLIC-QUESTION')
        expect(prompt).not.toContain('TEAM-ONLY-REMARK')
      }
    } finally {
      loader._load = load
    }
  }, 60_000)
})

describe('assignment of a new ticket', () => {
  it('leaves it unassigned without round-robin and copies no extra account', async () => {
    const newest = await create('users', { email: 'vis-newest@example.com', password: PW })
    const mail = mails()
    try {
      const ticket = await create('tickets', { subject: 'Unassigned', client: owner.id, status: 'open' })
      expect(ticket.assignedTo ?? null).toBeNull()
      await rest('POST', '/ticket-messages', { as: owner, body: { ticket: ticket.id, body: 'first line', authorType: 'client' } })
      await rest('POST', '/ticket-messages', { as: owner, body: { ticket: ticket.id, body: 'second line', authorType: 'client' } })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const recipients = mail.sent.flatMap((m) => [m.to, m.cc, m.bcc]).filter(Boolean).map(String)
      expect(recipients).not.toContain(String(newest.email))
    } finally {
      mail.restore()
    }
  }, 60_000)

  it('still assigns when round-robin is on', async () => {
    await payload.create({
      collection: 'payload-preferences' as never,
      data: { key: 'support-settings', value: { features: { roundRobin: true } }, user: { relationTo: 'users', value: agent.id } } as never,
      user: { ...agent, collection: 'users' } as never,
      overrideAccess: true,
    })
    invalidateSupportSettingsCache()
    const ticket = await create('tickets', { subject: 'Rotated', client: owner.id, status: 'open' })
    expect(ticket.assignedTo).toBeTruthy()
  }, 60_000)
})
