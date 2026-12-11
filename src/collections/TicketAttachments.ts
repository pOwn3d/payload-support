import type { Access, CollectionConfig, Where } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { attachmentRefs } from '../utils/attachments'
import { agentLinkedWhere } from '../utils/teamAccess'

/** Types a browser renders without running anything from them. No SVG, no HTML. */
export const DEFAULT_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
]

/** Newest messages scanned to find the files a client received. */
const MAX_CARRYING_MESSAGES = 5000

/** Files carried by the messages this client can read, as decided by the message access rule. */
async function receivedAttachmentIds(
  req: Parameters<Access>[0]['req'],
  slugs: CollectionSlugs,
): Promise<Array<number | string>> {
  const messages = await req.payload.find({
    collection: slugs.ticketMessages as never,
    where: { and: [{ 'attachments.uploads': { exists: true } }, { deletedAt: { exists: false } }] },
    // No `select`: it drops `hasMany` relationships nested in an array.
    sort: '-createdAt',
    depth: 0,
    limit: MAX_CARRYING_MESSAGES,
    overrideAccess: false,
    user: req.user,
    req,
  })
  return messages.docs.flatMap((message) =>
    attachmentRefs((message as { attachments?: unknown }).attachments, slugs)
      .filter((ref) => ref.field === 'uploads')
      .map((ref) => ref.id),
  )
}

export function createTicketAttachmentsCollection(
  slugs: CollectionSlugs,
  options?: { staticDir?: string; mimeTypes?: string[] },
): CollectionConfig {
  const staff: Access = async ({ req }) => {
    if (req.user?.collection !== slugs.users) return false
    return (await agentLinkedWhere(req, slugs, { allowUnlinked: true })) ?? true
  }

  return {
    slug: slugs.attachments,
    labels: { singular: 'Pièce jointe', plural: 'Pièces jointes' },
    admin: {
      group: 'Support',
      useAsTitle: 'filename',
      hidden: ({ user }) => user?.collection !== slugs.users,
    },
    upload: {
      // Outside `public/`: files are only served through the route that checks access.
      staticDir: options?.staticDir ?? 'private/ticket-attachments',
      mimeTypes: options?.mimeTypes ?? DEFAULT_ATTACHMENT_MIME_TYPES,
      pasteURL: false,
      modifyResponseHeaders: ({ headers }) => {
        headers.set('Cache-Control', 'private, no-store')
        headers.set('X-Content-Type-Options', 'nosniff')
        return headers
      },
    },
    fields: [
      { name: 'alt', type: 'text', label: 'Description' },
      {
        name: 'client',
        type: 'relationship',
        relationTo: slugs.supportClients,
        index: true,
        label: 'Déposé par (client)',
        admin: { readOnly: true },
      },
      { name: 'ticket', type: 'relationship', relationTo: slugs.tickets, index: true, admin: { readOnly: true } },
    ],
    hooks: {
      beforeChange: [
        ({ data, req }) => {
          // The owner comes from the session, never from the request body.
          if (req.user?.collection === slugs.supportClients) {
            data.client = req.user.id
            delete data.ticket
          }
          return data
        },
      ],
    },
    access: {
      create: ({ req }) => req.user?.collection === slugs.users || req.user?.collection === slugs.supportClients,
      read: async (args) => {
        const { req } = args
        if (req.user?.collection !== slugs.supportClients) return staff(args)
        const received = await receivedAttachmentIds(req, slugs)
        return {
          or: [
            { client: { equals: req.user.id } } as Where,
            { id: { in: received.length > 0 ? received : [-1] } } as Where,
          ],
        }
      },
      update: staff,
      delete: staff,
    },
    timestamps: true,
  }
}
