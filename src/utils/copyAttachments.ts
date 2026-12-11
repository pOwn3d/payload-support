import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Payload } from 'payload'
import type { CollectionSlugs } from './slugs'
import { attachmentRefs, SUPPORT_SLUGS_CONFIG_KEY, usesSupportAttachments } from './attachments'

export interface CopyAttachmentsResult {
  /** References still pointing only at the old collection. */
  pending: number
  /** Files created in the attachment collection (0 on a dry run). */
  copied: number
  /** References that could not be copied, with the reason. */
  failed: Array<{ collection: string; document: number | string; file: number | string; reason: string }>
}

const PAGE = 100

/**
 * Copies the attachments of existing messages and pending emails into the
 * plugin's attachment collection. Nothing is removed: the old files and the old
 * references stay. Safe to run again, already copied rows are skipped.
 *
 * Dry run unless `apply` is true.
 */
export async function copyLegacyAttachments(
  payload: Payload,
  { apply = false }: { apply?: boolean } = {},
): Promise<CopyAttachmentsResult> {
  const slugs = payload.config.custom?.[SUPPORT_SLUGS_CONFIG_KEY] as CollectionSlugs | undefined
  if (!slugs) throw new Error('supportPlugin is not registered in this Payload config.')
  if (!usesSupportAttachments(slugs)) {
    throw new Error(`Attachments are kept in your own "${slugs.media}" collection: nothing to copy.`)
  }

  const result: CopyAttachmentsResult = { pending: 0, copied: 0, failed: [] }
  const staticDir = (payload.collections as Record<string, any>)[slugs.media]?.config?.upload?.staticDir
  /** One copy per source file and owner. */
  const copies = new Map<string, number | string>()

  const copy = async (fileId: number | string, owner: number | string | undefined) => {
    const key = `${fileId}:${owner ?? ''}`
    const known = copies.get(key)
    if (known !== undefined) return known
    const source = (await payload.findByID({
      collection: slugs.media as never,
      id: fileId,
      depth: 0,
      overrideAccess: true,
    })) as unknown as { filename: string; mimeType: string; alt?: string }
    const data = await readFile(path.resolve(staticDir, path.basename(source.filename)))
    const created = await payload.create({
      collection: slugs.attachments as never,
      data: { alt: source.alt, ...(owner ? { client: owner } : {}) } as never,
      file: { name: source.filename, data, mimetype: source.mimeType, size: data.length },
      overrideAccess: true,
    })
    copies.set(key, created.id)
    result.copied++
    return created.id
  }

  const sources = [
    { collection: slugs.ticketMessages, ownerOf: (doc: any) => doc.ticket?.client },
    { collection: slugs.pendingEmails, ownerOf: (doc: any) => doc.client },
  ]

  for (const { collection, ownerOf } of sources) {
    if (!(payload.collections as Record<string, unknown>)[collection]) continue
    for (let page = 1; ; page++) {
      const found = await payload.find({
        collection: collection as never,
        where: { 'attachments.file': { exists: true } },
        // depth 1 resolves `ticket`, whose `client` is the owner.
        depth: 1,
        sort: 'id',
        limit: PAGE,
        page,
        overrideAccess: true,
      })

      for (const doc of found.docs as any[]) {
        const rawOwner = ownerOf(doc)
        const owner = typeof rawOwner === 'object' ? rawOwner?.id : rawOwner
        let changed = false
        const rows = []
        for (const row of doc.attachments ?? []) {
          const [ref] = attachmentRefs([{ file: row.file }], slugs)
          const done = attachmentRefs([{ uploads: row.uploads }], slugs).map((item) => item.id)
          const next = { id: row.id, file: ref?.id, uploads: done }
          if (ref && done.length === 0) {
            result.pending++
            if (apply) {
              try {
                next.uploads = [await copy(ref.id, owner)]
                changed = true
              } catch (error) {
                result.failed.push({
                  collection,
                  document: doc.id,
                  file: ref.id,
                  reason: error instanceof Error ? error.message : String(error),
                })
              }
            }
          }
          rows.push(next)
        }
        if (changed) {
          await payload.update({
            collection: collection as never,
            id: doc.id,
            data: { attachments: rows } as never,
            overrideAccess: true,
          })
        }
      }
      if (!found.hasNextPage) break
    }
  }

  return result
}
