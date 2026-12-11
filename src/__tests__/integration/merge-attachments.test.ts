import type { Payload } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { fixtures, slugs, type Doc } from './mergeFixtures'

/**
 * An attachment records its ticket (team scoping) and the account that uploaded
 * it (read access): a merge deletes both records, so both links have to follow.
 */
let payload: Payload
let f: ReturnType<typeof fixtures>
let agent: Doc

beforeAll(async () => {
  payload = await buildTestPayload()
  f = fixtures(payload)
  agent = await f.staff()
}, 120_000)

const upload = (owner: Doc): Promise<Doc> =>
  (payload.create as any)({
    collection: slugs.attachments,
    data: { client: owner.id },
    file: { name: 'note.txt', data: Buffer.from('note'), mimetype: 'text/plain', size: 4 },
    overrideAccess: true,
  })

const read = async (id: Doc['id']): Promise<Doc> =>
  (await payload.findByID({ collection: slugs.attachments as never, id, depth: 0, overrideAccess: true })) as Doc

describe('attachments of merged records', () => {
  it('follow the messages to the target ticket', async () => {
    const owner = await f.client()
    const source = await f.ticket(owner)
    const target = await f.ticket(owner)
    const file = await upload(owner)
    await f.message(source, { attachments: [{ uploads: [file.id] }] })
    expect((await read(file.id)).ticket).toBe(source.id)

    const res = await f.call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(res.status).toBe(200)
    expect((await read(file.id)).ticket).toBe(target.id)
  }, 60_000)

  it('go to the target client with the rest of the account', async () => {
    const source = await f.client()
    const target = await f.client()
    const file = await upload(source)

    const res = await f.call('clients', agent, { sourceId: source.id, targetId: target.id })

    expect(res.status).toBe(200)
    expect((await read(file.id)).client).toBe(target.id)
  }, 60_000)
})
