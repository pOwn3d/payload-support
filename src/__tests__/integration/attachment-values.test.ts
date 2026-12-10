import { describe, it, expect, beforeAll } from 'vitest'
import { handleEndpoints, type Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { DEFAULT_SLUGS } from '../../utils/slugs'

/** Attachment ownership, whatever shape the written value takes. */
const PW = 'test-pw-12345'
const slugs = DEFAULT_SLUGS

let payload: Payload
type Account = { id: number; token: string }
let alice: Account
let bob: Account
let aliceTicket: number
let bobTicket: number

async function account(email: string): Promise<Account> {
  const doc = await payload.create({
    collection: 'support-clients',
    data: { email, password: PW, firstName: 'A', lastName: 'B', company: 'C' },
    overrideAccess: true,
  })
  const { token } = await payload.login({ collection: 'support-clients', data: { email, password: PW } })
  return { id: doc.id as number, token: token as string }
}

async function rest(method: string, path: string, as: Account, body?: FormData | object) {
  const headers = new Headers({ Authorization: `JWT ${as.token}` })
  let sent: FormData | string | undefined
  if (body instanceof FormData) sent = body
  else if (body) {
    headers.set('Content-Type', 'application/json')
    sent = JSON.stringify(body)
  }
  const response = await handleEndpoints({
    config: payload.config,
    request: new Request(`http://localhost:3000/api${path}`, { method, headers, body: sent }),
  })
  const json = (response.headers.get('content-type') || '').includes('json')
    ? ((await response.json()) as Record<string, any>)
    : null
  return { status: response.status, json }
}

let counter = 0
async function upload(as: Account) {
  const name = `value-${++counter}.txt`
  const form = new FormData()
  form.append('file', new File([`content of ${name}`], name, { type: 'text/plain' }))
  const { json } = await rest('POST', '/ticket-attachments', as, form)
  return json!.doc as { id: number; filename: string }
}

const rel = (value: unknown) => ({ relationTo: 'ticket-attachments', value })

/** Every way of naming file `id` in the `attachments` of a message. */
const SHAPES: Record<string, (id: number, row?: string) => object> = {
  'uploads: n': (id, row) => ({ attachments: [{ id: row, uploads: id }] }),
  'uploads: "n"': (id, row) => ({ attachments: [{ id: row, uploads: String(id) }] }),
  'uploads: [n]': (id, row) => ({ attachments: [{ id: row, uploads: [id] }] }),
  'uploads: ["n"]': (id, row) => ({ attachments: [{ id: row, uploads: [String(id)] }] }),
  'uploads: [" n"]': (id, row) => ({ attachments: [{ id: row, uploads: [` ${id}`] }] }),
  'uploads: [n.0]': (id, row) => ({ attachments: [{ id: row, uploads: [`${id}.0`] }] }),
  'uploads: {id}': (id, row) => ({ attachments: [{ id: row, uploads: { id } }] }),
  'uploads: [{id}]': (id, row) => ({ attachments: [{ id: row, uploads: [{ id }] }] }),
  'uploads: {value}': (id, row) => ({ attachments: [{ id: row, uploads: rel(id) }] }),
  'uploads: [{value}]': (id, row) => ({ attachments: [{ id: row, uploads: [rel(id)] }] }),
  'uploads: [[n]]': (id, row) => ({ attachments: [{ id: row, uploads: [[id]] }] }),
  'uploads: {$push}': (id, row) => ({ attachments: [{ id: row, uploads: { $push: id } }] }),
  'uploads: {$push: []}': (id, row) => ({ attachments: [{ id: row, uploads: { $push: [id] } }] }),
  'row, not a list': (id, row) => ({ attachments: { id: row, uploads: [id] } }),
  'attachments: {$push}': (id) => ({ attachments: { $push: { uploads: [id] } } }),
  'attachments: {$push: []}': (id) => ({ attachments: { $push: [{ uploads: [id] }] } }),
  'attachments: {"0"}': (id) => ({ attachments: { 0: { uploads: [id] } } }),
  'dotted key': (id) => ({ 'attachments.0.uploads': [id] }),
  'list inside the list': (id) => ({ attachments: [[{ uploads: [id] }]] }),
}

/** Whether `as` can read the file, or has it on a message of the ticket. */
async function reached(as: Account, ticket: number, file: { id: number; filename: string }): Promise<boolean> {
  const served = await rest('GET', `/ticket-attachments/file/${file.filename}`, as)
  const { totalDocs } = await payload.count({
    collection: slugs.ticketMessages,
    where: { and: [{ ticket: { equals: ticket } }, { 'attachments.uploads': { equals: file.id } }] },
    overrideAccess: true,
  })
  return served.status === 200 || totalDocs > 0
}

beforeAll(async () => {
  payload = await buildTestPayload()
  alice = await account('values-alice@example.com')
  bob = await account('values-bob@example.com')
  const ticket = async (client: number) =>
    (await payload.create({
      collection: slugs.tickets,
      data: { subject: 'S', description: 'x', client, status: 'open' },
      overrideAccess: true,
    })).id as number
  aliceTicket = await ticket(alice.id)
  bobTicket = await ticket(bob.id)
}, 120_000)

describe('attachment ownership for every written shape', () => {
  it('on create', async () => {
    const reachedBy: string[] = []
    for (const [name, shape] of Object.entries(SHAPES)) {
      const file = await upload(alice)
      await rest('POST', '/ticket-messages', bob, { ticket: bobTicket, body: 'x', ...shape(file.id) })
      if (await reached(bob, bobTicket, file)) reachedBy.push(name)
    }
    expect(reachedBy).toEqual([])
  }, 120_000)

  it('on update, by id and in bulk', async () => {
    const reachedBy: string[] = []
    for (const [name, shape] of Object.entries(SHAPES)) {
      for (const bulk of [false, true]) {
        const file = await upload(alice)
        const own = await upload(bob)
        const message = (await rest('POST', '/ticket-messages', bob, {
          ticket: bobTicket,
          body: 'x',
          attachments: [{ uploads: [own.id] }],
        })).json!.doc
        const path = bulk ? `/ticket-messages?where[id][equals]=${message.id}` : `/ticket-messages/${message.id}`
        await rest('PATCH', path, bob, shape(file.id, message.attachments[0].id))
        if (await reached(bob, bobTicket, file)) reachedBy.push(`${name}${bulk ? ' (bulk)' : ''}`)
      }
    }
    expect(reachedBy).toEqual([])
  }, 120_000)

  it('on duplicate of a message the account can read', async () => {
    const file = await upload(alice)
    const source = (await rest('POST', '/ticket-messages', alice, {
      ticket: aliceTicket,
      body: 'x',
      attachments: [{ uploads: [file.id] }],
    })).json!.doc
    // A temporary invitation on the ticket.
    const invite = await payload.create({
      collection: 'ticket-collaborators' as never,
      data: {
        ticket: aliceTicket,
        client: bob.id,
        email: 'values-bob@example.com',
        role: 'viewer',
        invitedBy: { relationTo: 'support-clients', value: alice.id },
      } as never,
      overrideAccess: true,
    })
    const copied = await rest('POST', `/ticket-messages/${source.id}/duplicate`, bob, { ticket: bobTicket })
    expect(copied.status).toBe(400)
    await payload.delete({ collection: 'ticket-collaborators' as never, id: invite.id, overrideAccess: true })
    expect(await reached(bob, bobTicket, file)).toBe(false)
  })

  it('on an upload that names an existing file', async () => {
    const file = await upload(alice)
    const url = `/ticket-attachments/file/${file.filename}`

    await rest('POST', '/ticket-attachments', bob, { filename: file.filename })
    await rest('POST', '/ticket-attachments', bob, { filename: file.filename, url: `/api${url}`, mimeType: 'text/plain' })
    const form = new FormData()
    form.append('file', new File(['mine'], 'mine.txt', { type: 'text/plain' }))
    form.append('_payload', JSON.stringify({ filename: file.filename, url: `/api${url}` }))
    await rest('POST', '/ticket-attachments', bob, form)
    await rest('POST', `/ticket-attachments/${file.id}/duplicate`, bob, {})

    expect((await rest('GET', url, bob)).status).toBeGreaterThanOrEqual(400)
    const mine = await payload.find({
      collection: slugs.attachments as never,
      where: { and: [{ client: { equals: bob.id } }, { filename: { equals: file.filename } }] },
      overrideAccess: true,
    })
    expect(mine.totalDocs).toBe(0)
  })

  it('refuses a value it cannot read, even naming an own file', async () => {
    const own = await upload(bob)
    const unreadable: object[] = [
      ...['uploads: {value}', 'uploads: [[n]]', 'uploads: {$push}', 'row, not a list', 'attachments: {$push}', 'attachments: {"0"}']
        .map((name) => SHAPES[name](own.id)),
      { attachments: [{ file: [own.id] }] },
    ]
    for (const body of unreadable) {
      const sent = await rest('POST', '/ticket-messages', bob, { ticket: bobTicket, body: 'x', ...body })
      expect([JSON.stringify(body), sent.status, sent.json?.errors?.[0]?.message])
        .toEqual([JSON.stringify(body), 400, 'Pièce jointe introuvable.'])
    }
  })

  it('still accepts the own file under the usual shapes', async () => {
    for (const shape of ['uploads: [n]', 'uploads: n', 'uploads: [{id}]']) {
      const own = await upload(bob)
      const sent = await rest('POST', '/ticket-messages', bob, { ticket: bobTicket, body: 'x', ...SHAPES[shape](own.id) })
      expect(`${shape} ${sent.status}`).toBe(`${shape} 201`)
    }
  })
})
