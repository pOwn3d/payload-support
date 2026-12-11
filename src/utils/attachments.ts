import type { Payload } from 'payload'
import { DEFAULT_SLUGS, type CollectionSlugs } from './slugs'

type Id = number | string
type Ref = Id | { id?: Id } | null | undefined

/**
 * One row of an `attachments` array. `uploads` points at the plugin's own
 * collection, `file` at `collectionSlugs.media` (rows written before the
 * dedicated collection, or installs that bring their own).
 *
 * `uploads` is `hasMany` so that SQL adapters store it in the relationship table:
 * a new column next to `file` produces a SQLite migration that fails on data.
 */
export interface AttachmentRow {
  uploads?: Ref[] | null
  file?: Ref
}

export type AttachmentField = 'uploads' | 'file'

/** `config.custom` key under which the plugin publishes its resolved slugs. */
export const SUPPORT_SLUGS_CONFIG_KEY = 'supportSlugs'

/**
 * The plugin brings its own attachment collection unless the host pointed
 * `collectionSlugs.media` at a collection of its own.
 */
export function usesSupportAttachments(slugs: CollectionSlugs): boolean {
  return slugs.media === DEFAULT_SLUGS.media
}

/** Where a new upload goes, and which row field carries it. */
export function attachmentTarget(slugs: CollectionSlugs): { collection: string; field: AttachmentField } {
  return usesSupportAttachments(slugs)
    ? { collection: slugs.attachments, field: 'uploads' }
    : { collection: slugs.media, field: 'file' }
}

const idOf = (ref: Ref): Id | undefined => {
  const id = ref && typeof ref === 'object' ? ref.id : ref
  return id === null || id === '' ? undefined : id
}

/** Every file referenced by an `attachments` array, with the collection it lives in. */
export function attachmentRefs(
  rows: unknown,
  slugs: CollectionSlugs,
): Array<{ field: AttachmentField; collection: string; id: Id }> {
  if (!Array.isArray(rows)) return []
  return (rows as Array<AttachmentRow | null>).flatMap((row) => {
    const of = (field: AttachmentField, collection: string, refs: Ref[]) =>
      refs.flatMap((ref) => {
        const id = idOf(ref)
        return id === undefined ? [] : [{ field, collection, id }]
      })
    return [
      // Payload also stores a lone value in a `hasMany` field.
      ...of('uploads', slugs.attachments, ([] as Ref[]).concat(row?.uploads ?? [])),
      ...of('file', slugs.media, [row?.file]),
    ]
  })
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isId = (value: unknown): value is Id =>
  (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value !== '')

/** The id a reference names, or `undefined` when its shape is open to another reading. */
function strictId(value: unknown): Id | undefined {
  if (isId(value)) return value
  if (!isPlain(value) || !isId(value.id)) return undefined
  const ambiguous = Object.keys(value).some((key) => key === 'value' || key === 'relationTo' || key.startsWith('$'))
  return ambiguous ? undefined : value.id
}

/**
 * An untrusted `attachments` value reduced to row ids and file ids, or `null`
 * when any part of it is not one of the shapes understood here. Check and write
 * the result, never the input: the adapters accept more shapes than this.
 */
export function readAttachmentRows(input: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(input)) return null
  const rows: Array<Record<string, unknown>> = []
  for (const row of input) {
    if (!isPlain(row)) return null
    if (Object.keys(row).some((key) => key !== 'id' && key !== 'uploads' && key !== 'file')) return null
    const clean: Record<string, unknown> = {}
    if (isId(row.id)) clean.id = row.id
    if (row.uploads !== undefined && row.uploads !== null) {
      const ids = (Array.isArray(row.uploads) ? row.uploads : [row.uploads]).map(strictId)
      if (ids.includes(undefined)) return null
      clean.uploads = ids
    }
    if (row.file !== undefined) {
      const id = row.file === null ? null : strictId(row.file)
      if (id === undefined) return null
      clean.file = id
    }
    rows.push(clean)
  }
  return rows
}

/** Rows ready to be written on another document (ids only, no row id). */
export function copyAttachmentRows(rows: unknown): Array<Record<string, Id | Id[]>> {
  if (!Array.isArray(rows)) return []
  return (rows as Array<AttachmentRow | null>).flatMap((row) => {
    const copy: Record<string, Id | Id[]> = {}
    const uploads = (row?.uploads ?? []).flatMap((ref) => idOf(ref) ?? [])
    const file = idOf(row?.file)
    if (uploads.length > 0) copy.uploads = uploads
    if (file !== undefined) copy.file = file
    return Object.keys(copy).length > 0 ? [copy] : []
  })
}

/** Whether a collection records which portal account a document belongs to. */
export function recordsOwner(payload: Payload, collection: string, slugs: CollectionSlugs): boolean {
  const config = (payload.collections as Record<string, { config: any } | undefined>)[collection]?.config
  const fields: Array<{ name?: string; relationTo?: unknown }> = config?.flattenedFields ?? config?.fields ?? []
  return fields.some((field) => field.name === 'client' && field.relationTo === slugs.supportClients)
}
