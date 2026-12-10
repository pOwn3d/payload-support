import type { PayloadRequest, Where } from 'payload'
import { dbCount, dbFind, dbUpdate } from './db'

/** Several collections only exist when the matching feature is on. */
export function isRegistered(req: PayloadRequest, slug: string): boolean {
  return Boolean((req.payload.collections as Record<string, unknown> | undefined)?.[slug])
}

/** Every row matching `where`, however many there are. */
export async function findAll<T = any>(req: PayloadRequest, slug: string, where: Where): Promise<T[]> {
  if (!isRegistered(req, slug)) return []
  const result = await dbFind<T>(req.payload, slug, {
    where,
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req,
  })
  return result.docs
}

/**
 * Re-points every row whose `field` is `from` to `to`, and returns how many
 * moved. Throws if one is left behind: the caller deletes `from` next, which
 * would take the row, or its link, with it.
 *
 * `direct` writes the one field through the adapter, without hooks or
 * validation, for a row that an update would refuse or silently put back.
 */
export async function relink(
  req: PayloadRequest,
  check: () => void,
  slug: string,
  field: string,
  from: unknown,
  to: unknown,
  { direct = false }: { direct?: boolean } = {},
): Promise<number> {
  if (!isRegistered(req, slug)) return 0
  const where: Where = { [field]: { equals: from } }
  const rows = await findAll<{ id: number | string }>(req, slug, where)
  for (const row of rows) {
    if (direct) {
      await req.payload.db.updateOne({ collection: slug as never, id: row.id, data: { [field]: to }, req })
    } else {
      await dbUpdate(req.payload, slug, { id: row.id, data: { [field]: to }, overrideAccess: true, req })
    }
    check()
  }
  const left = await dbCount(req.payload, slug, { where, overrideAccess: true, req })
  if (left.totalDocs > 0) {
    throw new Error(`${left.totalDocs} row(s) of ${slug} still point at the merged record`)
  }
  return rows.length
}
