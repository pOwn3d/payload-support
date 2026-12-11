#!/usr/bin/env node

/**
 * Copies existing support attachments into the `ticket-attachments` collection.
 * Run it through Payload so that your config and environment are loaded:
 *
 *   npx payload run node_modules/@consilioweb/payload-support/scripts/copy-attachments.mjs
 *   npx payload run node_modules/@consilioweb/payload-support/scripts/copy-attachments.mjs -- --apply
 *
 * Dry run by default. Nothing is ever deleted.
 */

import { getPayload } from 'payload'
import { findConfig } from 'payload/node'
import { pathToFileURL } from 'node:url'
import { copyLegacyAttachments } from '@consilioweb/payload-support'

const apply = process.argv.includes('--apply')
const imported = await import(pathToFileURL(findConfig()).toString())
// Never push the development schema: on a migrated database it crashes or writes.
process.env.PAYLOAD_MIGRATING = 'true'
const payload = await getPayload({ config: await (imported.default ?? imported) })

const result = await copyLegacyAttachments(payload, { apply })
console.log(`\n  Mode:          ${apply ? 'COPY' : 'DRY RUN (nothing is written)'}`)
console.log(`  To be copied:  ${result.pending}`)
console.log(`  Files created: ${result.copied}`)
console.log(`  Failed:        ${result.failed.length}`)
for (const item of result.failed) {
  console.log(`    ${item.collection} ${item.document}, file ${item.file}: ${item.reason}`)
}
if (!apply) console.log('\n  Re-run with --apply to copy.')
console.log('')
process.exit(result.failed.length > 0 ? 1 : 0)
