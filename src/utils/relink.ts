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

/** The part of the SQL adapters (SQLite, Postgres) used below. */
interface SqlAdapter {
  name: string
  schemaName?: string
  drizzle: unknown
  sessions?: Record<string, { db: unknown }>
  execute?: (args: { drizzle: unknown; raw: string }) => PromiseLike<{
    rows: unknown[]
    rowCount?: number | null
    rowsAffected?: number
  }>
}

const snakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase()

/**
 * `relink` for a collection that is not registered because its feature was turned
 * off. Its table is still there and still points at `from`: deleting that record
 * would fail on the foreign key, or clear the link. No Payload operation reaches
 * these rows, so they are re-pointed by one UPDATE, in the transaction of `req`.
 */
export async function relinkDisabled(
  req: PayloadRequest,
  slug: string,
  field: string,
  from: number | string,
  to: number | string,
): Promise<number> {
  const adapter = req.payload.db as unknown as SqlAdapter
  const table = snakeCase(slug)
  const column = `${snakeCase(field)}_id`
  const schema = adapter.schemaName || 'public'
  // Everything below is written into the statement: only plain names and ids.
  // Other databases and id types are not supported by the plugin.
  if (!adapter.execute || ![table, column, schema].every((name) => /^\w+$/.test(name))) return 0
  if (![from, to].every((id) => Number.isSafeInteger(id))) return 0

  const drizzle = adapter.sessions?.[String(await req.transactionID)]?.db ?? adapter.drizzle
  const run = (raw: string) => adapter.execute!({ drizzle, raw })
  // A feature that was never on has no table.
  const found = await run(
    adapter.name === 'postgres'
      ? `SELECT 1 FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${table}' AND column_name = '${column}'`
      : `SELECT 1 FROM pragma_table_info('${table}') WHERE name = '${column}'`,
  )
  if (found.rows.length === 0) return 0

  const name = adapter.name === 'postgres' ? `"${schema}"."${table}"` : `"${table}"`
  const result = await run(`UPDATE ${name} SET "${column}" = ${Number(to)} WHERE "${column}" = ${Number(from)}`)
  return result.rowCount ?? result.rowsAffected ?? 0
}
