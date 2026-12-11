/**
 * The ownership hook on raw input. Payload 3.94 on SQLite cleans some of these
 * shapes before the hook runs; another version or adapter may not.
 */
import { describe, expect, it } from 'vitest'
import { createCheckAttachmentOwner } from '../utils/attachmentHooks'
import { attachmentRefs } from '../utils/attachments'
import { DEFAULT_SLUGS } from '../utils/slugs'

/** An account that owns file 1 only. */
const req = {
  user: { id: 5, collection: DEFAULT_SLUGS.supportClients },
  payload: {
    collections: {
      [DEFAULT_SLUGS.attachments]: { config: { fields: [{ name: 'client', relationTo: DEFAULT_SLUGS.supportClients }] } },
    },
    count: async ({ where }: any) => ({ totalDocs: where.and[0].id.equals === 1 ? 1 : 0 }),
  },
}

const write = (attachments: unknown) => {
  const data = { attachments }
  return Promise.resolve(createCheckAttachmentOwner(DEFAULT_SLUGS)({ data, operation: 'create', req } as never))
    .then(() => data.attachments)
}

describe('attachment values given to the ownership hook', () => {
  it('writes the ids it checked, not the input', async () => {
    expect(await write([{ uploads: { id: 1, filename: 'a' } }])).toEqual([{ uploads: [1] }])
    expect(await write([{ id: 'row', uploads: [{ id: 1 }], file: null }])).toEqual([{ id: 'row', uploads: [1], file: null }])
  })

  it.each([
    ['a lone value', [{ uploads: 2 }]],
    ['two readings', [{ uploads: [{ id: 1, value: 2 }] }]],
    ['operator inside an object', [{ uploads: [{ id: 1, $push: 2 }] }]],
    ['unknown row key', [{ uploads: [1], $push: { uploads: [2] } }]],
    ['row that is a list', [[{ uploads: [2] }]]],
    ['row that is a value', [2]],
    ['not a list', { $push: { uploads: [2] } }],
  ])('refuses: %s', async (_, value) => {
    await expect(write(value)).rejects.toThrow('Pièce jointe introuvable.')
  })

  it('lists a lone value as a reference', () => {
    expect(attachmentRefs([{ uploads: 2 }], DEFAULT_SLUGS).map((ref) => ref.id)).toEqual([2])
  })
})
