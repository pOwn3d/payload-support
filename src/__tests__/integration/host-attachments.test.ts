import { describe, it, expect } from 'vitest'
import type { CollectionConfig, PayloadRequest } from 'payload'
import { buildTestPayload, Media, Users } from './buildTestPayload'
import { createDeleteAccountEndpoint } from '../../endpoints/delete-account'
import { resolveSlugs } from '../../utils/slugs'
import { copyLegacyAttachments } from '../../utils/copyAttachments'

const PW = 'test-pw-12345'
const slugs = resolveSlugs({ media: 'host-files' })

const HostFiles: CollectionConfig = {
  slug: 'host-files',
  upload: { staticDir: '/tmp/payload-support-test-host-files' },
  fields: [{ name: 'client', type: 'relationship', relationTo: 'support-clients' }],
}

describe('a host that brings its own attachment collection', () => {
  it('keeps its collection, and ownership is read from its `client` field', async () => {
    const payload = await buildTestPayload({ collectionSlugs: { media: 'host-files' } }, { collections: [Users, Media, HostFiles] })
    expect(Object.keys(payload.collections)).not.toContain('ticket-attachments')
    await expect(copyLegacyAttachments(payload, { apply: true })).rejects.toThrow('nothing to copy')

    const makeClient = (email: string) =>
      payload.create({
        collection: 'support-clients',
        data: { email, password: PW, firstName: 'A', lastName: 'B', company: 'C' },
        overrideAccess: true,
      })
    const me = await makeClient('host-me@example.com')
    const other = await makeClient('host-other@example.com')
    const upload = (name: string, client?: number | string) =>
      payload.create({
        collection: 'host-files' as never,
        data: (client ? { client } : {}) as never,
        file: { name, data: Buffer.from(name), mimetype: 'text/plain', size: name.length },
        overrideAccess: true,
      })
    const mine = await upload('mine.txt', me.id)
    const theirs = await upload('theirs.txt', other.id)
    const unowned = await upload('unowned.txt')
    const ticket = await payload.create({
      collection: slugs.tickets,
      data: { subject: 'S', description: 'x', client: me.id, status: 'open' },
      overrideAccess: true,
    })

    const asMe = (file: number | string) =>
      payload.create({
        collection: slugs.ticketMessages,
        data: { ticket: ticket.id, body: 'x', attachments: [{ file }] },
        user: { ...me, collection: 'support-clients' },
        overrideAccess: false,
      })
    await expect(asMe(theirs.id)).rejects.toThrow('Pièce jointe introuvable.')
    await expect(asMe(unowned.id)).rejects.toThrow('Pièce jointe introuvable.')
    for (const value of [
      [theirs.id],
      String(theirs.id),
      { id: theirs.id },
      { relationTo: 'host-files', value: theirs.id },
      { $push: theirs.id },
    ]) {
      await expect(asMe(value as never)).rejects.toThrow('Pièce jointe introuvable.')
    }
    // Two readings of one value: whatever happens, only the checked one is stored.
    await asMe({ id: mine.id, value: theirs.id } as never).catch(() => {})
    const taken = await payload.count({
      collection: slugs.ticketMessages,
      where: { 'attachments.file': { equals: theirs.id } },
      overrideAccess: true,
    })
    expect(taken.totalDocs).toBe(0)
    await asMe(mine.id)
    await payload.create({
      collection: slugs.ticketMessages,
      data: { ticket: ticket.id, body: 'old', attachments: [{ file: theirs.id }, { file: unowned.id }] },
      overrideAccess: true,
    })

    const response = await createDeleteAccountEndpoint(slugs).handler!({
      payload,
      user: { ...me, collection: 'support-clients' },
      json: async () => ({ confirmPassword: PW }),
    } as unknown as PayloadRequest)
    expect(response.status).toBe(200)

    const left = await payload.find({ collection: 'host-files' as never, overrideAccess: true })
    expect(left.docs.map((doc) => doc.id).sort()).toEqual([theirs.id, unowned.id].sort())
  }, 120_000)
})
