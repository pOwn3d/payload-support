import { describe, it, expect, beforeAll } from 'vitest'
import { handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { createDeleteAccountEndpoint } from '../../endpoints/delete-account'
import { DEFAULT_SLUGS } from '../../utils/slugs'
import { createSplitTicketEndpoint } from '../../endpoints/split-ticket'
import { copyLegacyAttachments } from '../../utils/copyAttachments'

const PW = 'test-pw-12345'
const slugs = DEFAULT_SLUGS

let payload: Payload
type Account = { id: number | string; email: string; token: string; collection: string }
let alice: Account
let bob: Account
let agent: Account
let aliceTicket: number | string
let bobTicket: number | string

async function account(collection: string, email: string): Promise<Account> {
  const data =
    collection === 'users'
      ? { email, password: PW, name: 'Agent' }
      : { email, password: PW, firstName: 'A', lastName: 'B', company: 'C' }
  const doc = await payload.create({ collection: collection as never, data: data as never, overrideAccess: true })
  const { token } = await payload.login({ collection: collection as never, data: { email, password: PW } })
  return { id: (doc as { id: number }).id, email, token: token as string, collection }
}

/** A real REST request, so that access rules and file routes run as in an app. */
async function rest(method: string, path: string, as?: Account, body?: FormData | object) {
  const headers = new Headers()
  if (as) headers.set('Authorization', `JWT ${as.token}`)
  let payloadBody: FormData | string | undefined
  if (body instanceof FormData) payloadBody = body
  else if (body) {
    headers.set('Content-Type', 'application/json')
    payloadBody = JSON.stringify(body)
  }
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost:3000/api${path}`, { method, headers, body: payloadBody }),
  })
  const type = response.headers.get('content-type') || ''
  const json = type.includes('json') ? ((await response.json()) as Record<string, any>) : null
  return { status: response.status, json, headers: response.headers }
}

/** What the shipped upload forms do: ask where attachments go, then upload. */
async function upload(as: Account, name: string, mimetype = 'text/plain') {
  const target = await rest('GET', '/support/attachment-target', as)
  const collection: string = target.json?.collection ?? 'media'
  const field: string = target.json?.field ?? 'file'
  /** The value a row takes for this file. */
  const ref = (id: number) => (field === 'file' ? id : [id])
  const form = new FormData()
  form.append('file', new File([`content of ${name}`], name, { type: mimetype }))
  form.append('_payload', JSON.stringify({ alt: name }))
  const created = await rest('POST', `/${collection}`, as, form)
  const doc = created.json?.doc
  return { collection, field, status: created.status, doc, row: { [field]: ref(doc?.id) }, ref }
}

const post = (as: Account, ticket: number | string, attachments: object[], extra: object = {}) =>
  rest('POST', '/ticket-messages', as, { ticket, body: 'hi', attachments, ...extra })

beforeAll(async () => {
  payload = await buildTestPayload()
  alice = await account('support-clients', 'alice@example.com')
  bob = await account('support-clients', 'bob@example.com')
  agent = await account('users', 'agent@example.com')
  const ticket = async (client: number | string) =>
    (await payload.create({
      collection: slugs.tickets,
      data: { subject: 'S', description: 'x', client, status: 'open' },
      overrideAccess: true,
    })).id
  aliceTicket = await ticket(alice.id)
  bobTicket = await ticket(bob.id)
}, 120_000)

describe('ticket attachments', () => {
  it('are stored in their own collection, with per-ticket access', async () => {
    const file = await upload(alice, 'invoice.txt')
    expect(file.status).toBe(201)
    expect(file.collection).toBe('ticket-attachments')
    expect((await post(alice, aliceTicket, [file.row])).status).toBe(201)

    const fileUrl = `/${file.collection}/file/${file.doc.filename}`
    expect((await rest('GET', `/${file.collection}`)).status).toBe(403)
    expect((await rest('GET', fileUrl)).status).toBeGreaterThanOrEqual(400)

    expect((await rest('GET', `/${file.collection}`, bob)).json?.totalDocs).toBe(0)
    expect((await rest('GET', fileUrl, bob)).status).toBeGreaterThanOrEqual(400)
    expect((await rest('DELETE', `/${file.collection}/${file.doc.id}`, bob)).status).toBe(403)
    expect((await rest('DELETE', `/${file.collection}/${file.doc.id}`, alice)).status).toBe(403)

    const mine = await rest('GET', fileUrl, alice)
    expect(mine.status).toBe(200)
    expect(mine.headers.get('cache-control')).toBe('private, no-store')
    expect((await rest('GET', fileUrl, agent)).status).toBe(200)
  })

  it('checks ownership when a message is written', async () => {
    const theirs = await upload(alice, 'private.txt')
    const missing = await post(bob, bobTicket, [{ [theirs.field]: theirs.ref(999999) }])
    const foreign = await post(bob, bobTicket, [theirs.row])
    expect(foreign.status).toBe(400)
    expect(foreign.json?.errors?.[0]?.message).toBe(missing.json?.errors?.[0]?.message)

    const site = await payload.create({
      collection: 'media',
      data: { alt: 'site' },
      file: { name: 'site.txt', data: Buffer.from('site'), mimetype: 'text/plain', size: 4 },
      overrideAccess: true,
    })
    expect((await post(bob, bobTicket, [{ file: site.id }])).status).toBe(400)

    // Same rule when editing an own message.
    const own = await post(bob, bobTicket, [])
    const edited = await rest('PATCH', `/ticket-messages/${own.json!.doc.id}`, bob, {
      attachments: [theirs.row],
    })
    expect(edited.status).toBe(400)
  })

  it('lets a client read what the team attached to a public reply, not to an internal note', async () => {
    const reply = await upload(agent, 'report.txt')
    const note = await upload(agent, 'note.txt')
    await post(agent, aliceTicket, [reply.row], { authorType: 'admin', skipNotification: true })
    await post(agent, aliceTicket, [note.row], { authorType: 'admin', isInternal: true })

    expect((await rest('GET', `/${reply.collection}/file/${reply.doc.filename}`, alice)).status).toBe(200)
    expect((await rest('GET', `/${reply.collection}/file/${reply.doc.filename}`, bob)).status).toBeGreaterThanOrEqual(400)
    expect((await rest('GET', `/${note.collection}/file/${note.doc.filename}`, alice)).status).toBeGreaterThanOrEqual(400)
  })

  it('keeps edit and delete for the team, and limits file types', async () => {
    const file = await upload(alice, 'edit.txt')
    expect((await rest('PATCH', `/${file.collection}/${file.doc.id}`, agent, { alt: 'renamed' })).status).toBe(200)
    expect((await rest('DELETE', `/${file.collection}/${file.doc.id}`, agent)).status).toBe(200)
    expect((await upload(alice, 'page.html', 'text/html')).status).toBeGreaterThanOrEqual(400)
    expect((await upload(alice, 'drawing.svg', 'image/svg+xml')).status).toBeGreaterThanOrEqual(400)
    expect((await upload(alice, 'data.json', 'application/json')).status).toBeGreaterThanOrEqual(400)
  })

  it('follow ownership and use on account deletion', async () => {
    const carol = await account('support-clients', 'carol@example.com')
    const carolTicket = (await payload.create({
      collection: slugs.tickets,
      data: { subject: 'C', description: 'x', client: carol.id, status: 'open' },
      overrideAccess: true,
    })).id

    const sent = await upload(carol, 'sent.txt')
    const orphan = await upload(carol, 'orphan.txt')
    const fromTeam = await upload(agent, 'from-team.txt')
    const shared = await upload(carol, 'shared.txt')
    const foreign = await upload(bob, 'bob-keeps.txt')

    await post(carol, carolTicket, [sent.row, shared.row])
    await post(agent, carolTicket, [fromTeam.row], { authorType: 'admin', skipNotification: true })
    // The team re-used one of her files on another ticket.
    await post(agent, bobTicket, [shared.row], { authorType: 'admin', skipNotification: true })

    const response = await createDeleteAccountEndpoint(slugs).handler!({
      payload,
      user: { id: carol.id, email: carol.email, collection: slugs.supportClients },
      json: async () => ({ confirmPassword: PW }),
    } as unknown as PayloadRequest)
    expect(response.status).toBe(200)

    const exists = async (id: number | string) =>
      (await payload.count({ collection: sent.collection as never, where: { id: { equals: id } }, overrideAccess: true }))
        .totalDocs === 1
    expect(await exists(sent.doc.id)).toBe(false)
    expect(await exists(orphan.doc.id)).toBe(false)
    expect(await exists(fromTeam.doc.id)).toBe(false)
    expect(await exists(shared.doc.id)).toBe(true)
    expect(await exists(foreign.doc.id)).toBe(true)
  })

  it('ignores a ticket chosen by the uploading client', async () => {
    const form = new FormData()
    form.append('file', new File(['x'], 'chosen.txt', { type: 'text/plain' }))
    form.append('_payload', JSON.stringify({ ticket: bobTicket, client: bob.id }))
    const { json } = await rest('POST', '/ticket-attachments', alice, form)
    const stored = (await payload.findByID({
      collection: slugs.attachments as never,
      id: json!.doc.id,
      depth: 0,
      overrideAccess: true,
    })) as any
    expect(stored.client).toBe(alice.id)
    expect(stored.ticket ?? null).toBeNull()
  })

  it('stop being served once the team reply that carried them is removed', async () => {
    const file = await upload(agent, 'withdrawn.txt')
    const reply = await post(agent, aliceTicket, [file.row], { authorType: 'admin', skipNotification: true })
    const url = `/ticket-attachments/file/${file.doc.filename}`
    expect((await rest('GET', url, alice)).headers.get('x-content-type-options')).toBe('nosniff')
    await payload.update({
      collection: slugs.ticketMessages,
      id: reply.json!.doc.id,
      data: { deletedAt: new Date().toISOString() },
      overrideAccess: true,
    })
    expect((await rest('GET', url, alice)).status).toBeGreaterThanOrEqual(400)
  })

  it('come from a direct upload', async () => {
    expect(payload.collections['ticket-attachments' as never]).toMatchObject({ config: { upload: { pasteURL: false } } })
  })

  it('tells only signed-in accounts where to upload', async () => {
    expect((await rest('GET', '/support/attachment-target')).status).toBe(401)
  })

  it('follow a message moved to a new ticket', async () => {
    const file = await upload(alice, 'moved.txt')
    const message = await post(alice, aliceTicket, [file.row])
    const response = await createSplitTicketEndpoint(slugs).handler!({
      payload,
      user: { id: agent.id, collection: 'users' },
      json: async () => ({ messageId: message.json!.doc.id, subject: 'Split' }),
    } as unknown as PayloadRequest)
    const { ticketId } = (await response.json()) as { ticketId: number }
    const moved = await payload.find({
      collection: slugs.ticketMessages,
      where: { ticket: { equals: ticketId } },
      depth: 0,
      overrideAccess: true,
    })
    expect(moved.docs.flatMap((m: any) => m.attachments ?? []).flatMap((a: any) => a.uploads ?? [])).toContain(file.doc.id)
  })

  it('follow team scoping for agents', async () => {
    const team = await payload.create({
      collection: slugs.supportTeams,
      data: { name: 'Other team', members: [] },
      overrideAccess: true,
    })
    const scoped = (await payload.create({
      collection: slugs.tickets,
      data: { subject: 'Scoped', description: 'x', client: alice.id, status: 'open', team: team.id },
      overrideAccess: true,
    })).id
    const file = await upload(alice, 'scoped.txt')
    await post(alice, scoped, [file.row])
    const url = `/ticket-attachments/file/${file.doc.filename}`

    expect((await rest('GET', url, agent)).status).toBe(200)
    process.env.SUPPORT_TEAM_SCOPING = 'true'
    try {
      expect((await rest('GET', url, agent)).status).toBeGreaterThanOrEqual(400)
      expect((await rest('DELETE', `/ticket-attachments/${file.doc.id}`, agent)).status).toBeGreaterThanOrEqual(400)
    } finally {
      delete process.env.SUPPORT_TEAM_SCOPING
    }
  })

  it('can be copied from messages written before the dedicated collection', async () => {
    const old = await payload.create({
      collection: 'media',
      data: { alt: 'old' },
      file: { name: 'old.txt', data: Buffer.from('old content'), mimetype: 'text/plain', size: 11 },
      overrideAccess: true,
    })
    const message = await payload.create({
      collection: slugs.ticketMessages,
      data: { ticket: aliceTicket, body: 'old', authorType: 'client', authorClient: alice.id, attachments: [{ file: old.id }] },
      overrideAccess: true,
    })
    const read = async () =>
      (await payload.findByID({ collection: slugs.ticketMessages, id: message.id, depth: 0, overrideAccess: true })) as any

    const dry = await copyLegacyAttachments(payload)
    expect(dry).toMatchObject({ pending: 1, copied: 0, failed: [] })
    expect((await read()).attachments[0].uploads ?? []).toEqual([])

    expect(await copyLegacyAttachments(payload, { apply: true })).toMatchObject({ pending: 1, copied: 1, failed: [] })
    const row = (await read()).attachments[0]
    expect(row.file).toBe(old.id)
    expect((await payload.count({ collection: 'media', where: { id: { equals: old.id } }, overrideAccess: true })).totalDocs).toBe(1)

    const copy = (await payload.findByID({
      collection: slugs.attachments as never,
      id: row.uploads[0],
      depth: 0,
      overrideAccess: true,
    })) as any
    expect(copy.client).toBe(alice.id)
    expect(copy.filesize).toBe(11)
    expect((await rest('GET', `/ticket-attachments/file/${copy.filename}`, alice)).status).toBe(200)
    expect((await rest('GET', `/ticket-attachments/file/${copy.filename}`, bob)).status).toBeGreaterThanOrEqual(400)

    expect(await copyLegacyAttachments(payload, { apply: true })).toMatchObject({ pending: 0, copied: 0 })

    // An owner may still edit a message that carries an old reference.
    const edited = await rest('PATCH', `/ticket-messages/${message.id}`, alice, {
      body: 'edited',
      attachments: [{ id: row.id, file: row.file, uploads: row.uploads }],
    })
    expect(edited.status).toBe(200)
  })
})
