import type { CollectionAfterChangeHook, CollectionBeforeValidateHook } from 'payload'
import { APIError } from 'payload'
import type { CollectionSlugs } from './slugs'
import { attachmentRefs, readAttachmentRows, recordsOwner } from './attachments'

/**
 * A portal account may only attach files it uploaded itself. References already
 * on the message are left alone, so older messages stay editable.
 */
export function createCheckAttachmentOwner(slugs: CollectionSlugs): CollectionBeforeValidateHook {
  return async ({ data, operation, originalDoc, req }) => {
    if (req.user?.collection !== slugs.supportClients) return data
    const refused = () => new APIError('Pièce jointe introuvable.', 400)

    const written = data as Record<string, unknown>
    if (written.attachments === undefined || written.attachments === null) return data
    const rows = readAttachmentRows(written.attachments)
    if (!rows) throw refused()
    written.attachments = rows

    const key = (ref: { field: string; id: unknown }) => `${ref.field}:${ref.id}`
    // Only an update keeps references: on a duplicate, `originalDoc` is the copied message.
    const previous = operation === 'update' ? (originalDoc as { attachments?: unknown })?.attachments : undefined
    const kept = new Set(attachmentRefs(previous, slugs).map(key))
    const added = attachmentRefs(rows, slugs).filter((ref) => !kept.has(key(ref)))

    for (const ref of added) {
      let owned = false
      if (recordsOwner(req.payload, ref.collection, slugs)) {
        try {
          const found = await req.payload.count({
            collection: ref.collection as never,
            where: { and: [{ id: { equals: ref.id } }, { client: { equals: req.user.id } }] },
            overrideAccess: true,
            req,
          })
          owned = found.totalDocs > 0
        } catch {
          owned = false
        }
      }
      // Same answer for "does not exist" and "not yours".
      if (!owned) throw refused()
    }
    return data
  }
}

/** Records the ticket of a file, so that team scoping applies to it. */
export function createLinkAttachmentsToTicket(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, req }) => {
    const ids = attachmentRefs(doc.attachments, slugs)
      .filter((ref) => ref.field === 'uploads')
      .map((ref) => ref.id)
    const ticket = typeof doc.ticket === 'object' ? doc.ticket?.id : doc.ticket
    if (ids.length === 0 || !ticket) return doc
    await req.payload.update({
      collection: slugs.attachments as never,
      where: { and: [{ id: { in: ids } }, { ticket: { exists: false } }] },
      data: { ticket } as never,
      overrideAccess: true,
      // No `user`: the owner of the file must not change here.
      req: { transactionID: req.transactionID },
    })
    return doc
  }
}
