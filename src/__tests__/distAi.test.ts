import { describe, it, expect, afterAll } from 'vitest'
import { build } from 'tsup'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The AI paths must run from the PUBLISHED ESM output, not only from `src/`: a
 * `require()` in an ESM bundle becomes tsup's "Dynamic require is not supported"
 * stub, which no test importing the sources can see.
 *
 * The SDK is a local stand-in written next to the bundle: nothing leaves the machine.
 */
const cache = join(process.cwd(), 'node_modules', '.cache')
mkdirSync(cache, { recursive: true })
const out = mkdtempSync(join(cache, 'dist-ai-'))

afterAll(() => rmSync(out, { recursive: true, force: true }))

describe('AI features in the built package', () => {
  it('loads the AI SDK from the ESM bundle', async () => {
    await build({
      config: false,
      entry: { index: 'src/index.ts' },
      outDir: out,
      format: ['esm'],
      target: 'es2022',
      splitting: false,
      dts: false,
      silent: true,
      external: ['@anthropic-ai/sdk', 'payload', 'payload/shared', 'next', 'next/headers'],
    })

    const sdk = join(out, 'node_modules', '@anthropic-ai', 'sdk')
    mkdirSync(sdk, { recursive: true })
    writeFileSync(join(sdk, 'package.json'), '{"name":"@anthropic-ai/sdk","type":"module","exports":"./index.js"}')
    writeFileSync(
      join(sdk, 'index.js'),
      "export default class { messages = { create: async () => ({ content: [{ type: 'text', text: '- from the stand-in' }] }) } }",
    )
    writeFileSync(
      join(out, 'run.js'),
      `import { generateTicketSynthesis } from './index.js'
const payload = {
  config: { custom: {} },
  find: async ({ collection }) => ({ docs: collection === 'ticket-messages' ? [{ authorType: 'client', body: 'hello' }] : [] }),
  findByID: async () => ({ id: 1, subject: 'dist' }),
  update: async () => ({}),
}
const result = await generateTicketSynthesis({ payload, slugs: { tickets: 'tickets', ticketMessages: 'ticket-messages' }, ticketId: 1 })
console.log('RESULT ' + JSON.stringify(result))
`,
    )

    const env = { ...process.env, ANTHROPIC_API_KEY: 'test-key' }
    const stdout = execFileSync(process.execPath, [join(out, 'run.js')], { env, encoding: 'utf8', stdio: 'pipe' })
    const result = JSON.parse(stdout.split('RESULT ')[1]!) as { status: string; summary: string }

    expect(result).toMatchObject({ status: 'done', summary: '- from the stand-in' })
    // No bundler can follow a computed specifier: every load must name the module.
    expect(readFileSync(join(out, 'index.js'), 'utf8')).not.toMatch(/import\(moduleName\)|__require\(["']@anthropic-ai/)
  }, 120_000)
})
