import type { Field } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { usesSupportAttachments } from '../utils/attachments'

/** The `attachments` array shared by ticket messages and pending emails. */
export function attachmentsField(slugs: CollectionSlugs, label?: string): Field {
  return {
    name: 'attachments',
    type: 'array',
    ...(label ? { label } : {}),
    fields: usesSupportAttachments(slugs)
      ? [
          { name: 'uploads', type: 'upload', relationTo: slugs.attachments, hasMany: true, label: 'Fichiers' },
          {
            name: 'file',
            type: 'upload',
            relationTo: slugs.media,
            label: 'Fichier (ancien emplacement)',
            admin: { condition: (_, sibling) => Boolean(sibling?.file) },
          },
        ]
      : [{ name: 'file', type: 'upload', relationTo: slugs.media, required: true, label: 'Fichier' }],
  }
}
