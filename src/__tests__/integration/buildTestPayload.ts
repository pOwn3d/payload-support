import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildConfig, getPayload, type Payload, type CollectionConfig, type Plugin, type SanitizedConfig } from 'payload'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import sharp from 'sharp'
import { supportPlugin } from '../../plugin'
import type { SupportPluginConfig } from '../../types'

/**
 * Boots a real Payload instance backed by an in-memory SQLite database, with the
 * support plugin applied. Used by integration tests to exercise access control,
 * hooks and endpoints for real (the unit tests only cover pure functions).
 *
 * `skipViews: true` avoids loading the admin view components (which resolve to the
 * built dist subpath and need bundling) — integration tests use the Local API only.
 */

// Minimal host collections the plugin relies on.
export const Users: CollectionConfig = {
  slug: 'users',
  auth: true,
  fields: [{ name: 'name', type: 'text' }],
}

export const Media: CollectionConfig = {
  slug: 'media',
  upload: { staticDir: '/tmp/payload-support-test-media' },
  fields: [{ name: 'alt', type: 'text' }],
}

// The notification collection a host provides; the plugin only writes to it.
const AdminNotifications: CollectionConfig = {
  slug: 'admin-notifications',
  fields: ['title', 'message', 'type', 'link', 'recipient', 'read'].map((name) => ({ name, type: 'text' as const })),
}

let cached: Promise<Payload> | null = null

/**
/**
 * Set to a THROWAWAY local database to run the transaction and numbering tests
 * against Postgres. Each test file gets its own schema.
 */
const POSTGRES_URL = process.env.SUPPORT_TEST_POSTGRES_URL

/** `transactional` left out keeps the default of the adapter: off on SQLite, on for Postgres. */
async function testDatabase(transactional?: boolean) {
  if (POSTGRES_URL) {
    const { postgresAdapter } = await import('@payloadcms/db-postgres')
    return postgresAdapter({
      pool: { connectionString: POSTGRES_URL },
      schemaName: `t_${process.pid}_${Date.now()}`,
      ...(transactional === false ? { transactionOptions: false as const } : {}),
    })
  }
  if (!transactional) return sqliteAdapter({ client: { url: ':memory:' } })
  // SQLite transactions are off by default. A file is required: every libsql
  // transaction on `:memory:` would see its own empty database.
  const file = join(mkdtempSync(join(tmpdir(), 'payload-support-')), 'test.db')
  return sqliteAdapter({ client: { url: `file:${file}` }, transactionOptions: {} })
}

/**
 * `overrides` only applies to the first call of a test file (one instance per worker).
 * `collections` replaces the host collections, to mimic another host app.
 */
export function buildTestPayload(
  overrides: SupportPluginConfig = {},
  {
    transactional,
    notifications = false,
    collections = [Users, Media],
    laterPlugins = [],
  }: {
    transactional?: boolean
    notifications?: boolean
    collections?: CollectionConfig[]
    laterPlugins?: Plugin[]
  } = {},
): Promise<Payload> {
  if (cached) return cached
  process.env.PAYLOAD_SECRET = process.env.PAYLOAD_SECRET || 'test-secret-payload-support-integration'
  cached = (async () => {
    const config: SanitizedConfig = await buildConfig({
      secret: process.env.PAYLOAD_SECRET as string,
      db: await testDatabase(transactional),
      editor: lexicalEditor(),
      collections: [...collections, ...(notifications ? [AdminNotifications] : [])],
      plugins: [
        supportPlugin({
          // A fresh folder: Payload probes taken names one by one.
          attachments: { staticDir: mkdtempSync(join(tmpdir(), 'payload-support-test-')) },
          ...overrides,
          features: { chat: false, pendingEmails: false, ...overrides.features },
          skipViews: true,
        }),
        ...laterPlugins,
      ],
      sharp,
      telemetry: false,
      // Outside production Payload spawns a detached `generate:types` process on
      // init; it outlives the test run and piles up.
      typescript: { autoGenerate: false },
    })
    return getPayload({ config })
  })()
  return cached
}
