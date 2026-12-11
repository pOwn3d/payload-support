import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildConfig, getPayload, type Payload } from 'payload'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vitest'
import { Media, Users } from './buildTestPayload'
import { fixtures, slugs, type Doc } from './mergeFixtures'
import { supportPlugin } from '../../plugin'

/**
 * Turning a feature off keeps its table and rows, which still point at tickets
 * although no collection reaches them. The same database is opened twice: with
 * the features on to write them, then off to merge.
 */
const FEATURES = ['timeTracking', 'chat', 'pendingEmails', 'mcp'] as const
const POSTGRES_URL = process.env.SUPPORT_TEST_POSTGRES_URL
const file = join(mkdtempSync(join(tmpdir(), 'payload-support-')), 'test.db')
const schemaName = `t_${process.pid}_${Date.now()}`

async function boot(on: boolean): Promise<Payload> {
  process.env.PAYLOAD_SECRET = process.env.PAYLOAD_SECRET || 'test-secret-payload-support-integration'
  // The second start must leave the tables of the first one alone.
  const db = POSTGRES_URL
    ? (await import('@payloadcms/db-postgres')).postgresAdapter({ pool: { connectionString: POSTGRES_URL }, schemaName, push: on })
    : sqliteAdapter({ client: { url: `file:${file}` }, transactionOptions: {}, push: on })
  const config = await buildConfig({
    secret: process.env.PAYLOAD_SECRET,
    db,
    editor: lexicalEditor(),
    collections: [Users, Media],
    plugins: [
      supportPlugin({
        attachments: { staticDir: mkdtempSync(join(tmpdir(), 'payload-support-test-')) },
        features: Object.fromEntries(FEATURES.map((name) => [name, on])),
        skipViews: true,
      }),
    ],
    sharp,
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  return getPayload({ config, key: on ? 'features-on' : 'features-off' })
}

describe('merging after a feature was turned off', () => {
  let before: Payload
  let after: Payload

  beforeAll(async () => {
    before = await boot(true)
    after = await boot(false)
  }, 120_000)

  it('moves the rows of the disabled collections to the target, and loses none', async () => {
    const seed = fixtures(before)
    const agent = await seed.staff()
    const owner = await seed.client()
    const source = await seed.ticket(owner)
    const target = await seed.ticket(owner)
    await seed.message(source)
    const row = (collection: string, data: Record<string, unknown>) =>
      before.db.create({ collection: collection as never, data }) as Promise<Doc>
    const rows: Array<[string, string, Doc]> = [
      [slugs.timeEntries, 'ticket', await seed.create(slugs.timeEntries, { ticket: source.id, duration: 25, date: new Date().toISOString() })],
      [slugs.chatMessages, 'ticket', await row(slugs.chatMessages, { ticket: source.id, session: 's', client: owner.id, senderType: 'client', message: 'hi' })],
      [slugs.pendingEmails, 'processedTicket', await row(slugs.pendingEmails, { processedTicket: source.id, senderEmail: 'a@example.com', subject: 's', body: 'b' })],
      [slugs.replyDrafts, 'ticket', await row(slugs.replyDrafts, { ticket: source.id, body: 'draft' })],
    ]
    expect(Object.keys(after.collections)).not.toContain(slugs.timeEntries)

    const res = await fixtures(after).call('tickets', agent, { sourceTicketId: source.id, targetTicketId: target.id })

    expect(res.status).toBe(200)
    for (const [collection, field, doc] of rows) {
      const stored: any = await before.findByID({ collection: collection as never, id: doc.id, depth: 0, overrideAccess: true })
      expect(stored[field], collection).toBe(target.id)
    }
    const merged: any = await after.findByID({ collection: slugs.tickets as never, id: target.id, depth: 0, overrideAccess: true })
    expect(merged.totalTimeMinutes).toBe(25)
  }, 120_000)
})
