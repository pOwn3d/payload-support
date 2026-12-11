import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Runs the shipped maintenance commands, for real, against a throwaway host
 * project with its own SQLite file, built by migrations like a live site. The
 * commands run in development mode, where Payload would otherwise push the schema.
 */

const run = promisify(execFile)
const REPO = process.cwd()
const TIMEOUT = 180_000

let host: string

async function exec(command: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'development', INIT_CWD: host }
  delete env.PAYLOAD_CONFIG_PATH
  const { stdout, stderr } = await run(command, args, { cwd: host, env, timeout: TIMEOUT })
  return `${stdout}\n${stderr}`
}

const cli = (script: string, ...args: string[]) => exec(process.execPath, [join(REPO, 'scripts', script), ...args])

const database = () => readFileSync(join(host, 'host.db'))

const copyAttachments = (...args: string[]) =>
  exec('npx', ['payload', 'run', 'copy/scripts/copy-attachments.mjs', '--', ...args])

/** Runs `body` with a booted `payload` in the host project and returns its `result`. */
async function inHost<T = unknown>(body: string): Promise<T> {
  writeFileSync(join(host, 'probe.mjs'), `
import { writeFileSync } from 'node:fs'
import { getPayload } from 'payload'
process.env.PAYLOAD_MIGRATING = 'true' // the probe must not alter the schema either
const config = (await import('./src/payload.config.ts')).default
const payload = await getPayload({ config: await config })
let result = null
${body}
writeFileSync('probe.json', JSON.stringify(result))
process.exit(0)
`)
  await exec('npx', ['payload', 'run', 'probe.mjs'])
  return JSON.parse(readFileSync(join(host, 'probe.json'), 'utf8')) as T
}

const snapshot = () => inHost<Record<string, unknown>>(`
result = {}
for (const slug of ['tickets', 'ticket-messages', 'support-clients']) {
  result[slug] = (await payload.count({ collection: slug, overrideAccess: true })).totalDocs
}
const flagged = await payload.count({ collection: 'tickets', where: { slaResolutionBreached: { equals: true } }, overrideAccess: true })
result.flagged = flagged.totalDocs
`)

beforeAll(async () => {
  host = mkdtempSync(join(tmpdir(), 'payload-support-cli-'))
  symlinkSync(join(REPO, 'node_modules'), join(host, 'node_modules'))
  mkdirSync(join(host, 'src'))
  writeFileSync(join(host, 'package.json'), JSON.stringify({ name: 'throwaway-host', type: 'module' }))
  writeFileSync(join(host, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }))
  // Naming the package in `src/` passes the detection gate and, at the same time,
  // stops the command from running the package manager.
  writeFileSync(join(host, 'src/payload.config.ts'), `
// Uses @consilioweb/payload-support
import { buildConfig } from 'payload'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { supportPlugin } from ${JSON.stringify(join(REPO, 'src/plugin.ts'))}

export default buildConfig({
  secret: 'throwaway-secret-for-the-cli-test',
  db: sqliteAdapter({ client: { url: ${JSON.stringify(`file:${join(host, 'host.db')}`)} }, migrationDir: ${JSON.stringify(join(host, 'migrations'))} }),
  editor: lexicalEditor(),
  collections: [
    { slug: 'users', auth: true, fields: [] },
    { slug: 'media', upload: { staticDir: ${JSON.stringify(join(host, 'media'))} }, fields: [] },
  ],
  plugins: [supportPlugin({
    skipViews: true,
    attachments: { staticDir: ${JSON.stringify(join(host, 'attachments'))} },
    features: { chat: false, pendingEmails: false },
  })],
  telemetry: false,
  typescript: { autoGenerate: false },
})
`)
  // The script imports the package by name: give a copy of it the sources, not `dist`.
  const stub = join(host, 'copy/node_modules/@consilioweb/payload-support')
  mkdirSync(stub, { recursive: true })
  mkdirSync(join(host, 'copy/scripts'))
  copyFileSync(join(REPO, 'scripts/copy-attachments.mjs'), join(host, 'copy/scripts/copy-attachments.mjs'))
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
  writeFileSync(join(stub, 'index.js'), `export { copyLegacyAttachments } from ${JSON.stringify(join(REPO, 'src/utils/copyAttachments.ts'))}`)
  await exec('npx', ['payload', 'migrate:create', 'initial'])
  await exec('npx', ['payload', 'migrate'])
  await inHost(`
const client = await payload.create({ collection: 'support-clients', data: { email: 'cli@example.com', password: 'test-pw-12345', firstName: 'C', lastName: 'L', company: 'Co' }, overrideAccess: true })
const ticket = await payload.create({ collection: 'tickets', data: { subject: 'false breach', client: client.id, status: 'open', priority: 'normal' }, overrideAccess: true })
const data = Buffer.from('legacy attachment')
const file = await payload.create({ collection: 'media', data: {}, file: { data, name: 'legacy.txt', mimetype: 'text/plain', size: data.length }, overrideAccess: true })
await payload.create({ collection: 'ticket-messages', data: { ticket: ticket.id, body: 'hello', authorType: 'client', authorClient: client.id, skipNotification: true, attachments: [{ file: file.id }] }, overrideAccess: true })
await payload.db.updateOne({ collection: 'tickets', id: ticket.id, data: { status: 'resolved', resolvedAt: '2026-01-05T10:00:00.000Z', slaResolutionDue: '2026-01-05T12:00:00.000Z', slaResolutionBreached: true } })
`)
}, TIMEOUT * 2)

afterAll(() => {
  if (host) rmSync(host, { recursive: true, force: true })
})

// The steps share one database, in order.
describe('maintenance commands on a real host', () => {
  const seeded = { tickets: 1, 'ticket-messages': 1, 'support-clients': 1, flagged: 1 }

  it('support-audit-sla reads and writes nothing without --fix', async () => {
    const before = database()
    const output = await cli('audit-sla-breaches.mjs')
    expect(output).toContain('1 FALSE breach')
    expect(database().equals(before), 'database file changed').toBe(true)
    expect(await snapshot()).toEqual(seeded)
  }, TIMEOUT)

  it('support-audit-sla --fix clears the false flag', async () => {
    const output = await cli('audit-sla-breaches.mjs', '--fix')
    expect(output).toContain('Cleared 1 of 1')
    expect(await snapshot()).toEqual({ ...seeded, flagged: 0 })
  }, TIMEOUT)

  it('copy-attachments writes nothing without --apply', async () => {
    const before = database()
    const output = await copyAttachments()
    expect(output).toMatch(/To be copied:\s+1\b/)
    expect(database().equals(before), 'database file changed').toBe(true)
  }, TIMEOUT)

  it('copy-attachments --apply copies the file', async () => {
    const output = await copyAttachments('--apply')
    expect(output).toMatch(/Files created:\s+1\b/)
  }, TIMEOUT)

  it('support-uninstall writes nothing without --confirm', async () => {
    const before = database()
    const output = await cli('uninstall.mjs')
    expect(output).toContain('Nothing was deleted')
    expect(database().equals(before), 'database file changed').toBe(true)
    expect(await snapshot()).toEqual({ ...seeded, flagged: 0 })
  }, TIMEOUT)

  it('support-uninstall --confirm deletes the rows', async () => {
    await cli('uninstall.mjs', '--confirm')
    expect(await snapshot()).toEqual({ tickets: 0, 'ticket-messages': 0, 'support-clients': 0, flagged: 0 })
  }, TIMEOUT)
})
