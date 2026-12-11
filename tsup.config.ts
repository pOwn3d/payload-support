import { defineConfig, type Options } from 'tsup'
import { rmSync } from 'fs'
import { sassPlugin } from 'esbuild-sass-plugin'

const serverExternals = [
  'payload',
  'payload/shared',
  '@payloadcms/ui',
  '@payloadcms/translations',
  '@payloadcms/next',
  '@payloadcms/next/templates',
  'react',
  'react-dom',
  'react/jsx-runtime',
  'next',
  'next/navigation',
  'next/link',
  'next/headers',
  '@consilioweb/payload-support',
  '@consilioweb/payload-support/client',
  '@consilioweb/payload-support/views',
  '@anthropic-ai/sdk',
  'openai',
]

const clientExternals = [
  'payload',
  'payload/shared',
  '@payloadcms/ui',
  '@payloadcms/translations',
  '@payloadcms/next',
  '@payloadcms/next/templates',
  'react',
  'react-dom',
  'react/jsx-runtime',
  'next',
  'next/navigation',
  'next/link',
  '@consilioweb/payload-support',
  '@consilioweb/payload-support/client',
]

rmSync('dist', { recursive: true, force: true })

const sharedConfig: Partial<Options> = {
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: false,
  splitting: false,
  treeshake: true,
  target: 'es2022',
  external: serverExternals,
  clean: false,
}

export default defineConfig([
  // Server entry — plugin + collections + types
  {
    ...sharedConfig,
    entry: { index: 'src/index.ts' },
  },
  // Client barrel
  {
    ...sharedConfig,
    external: clientExternals,
    entry: { client: 'src/client.ts' },
    onSuccess: async () => {
      const { readFileSync, writeFileSync } = await import('fs')
      for (const file of ['dist/client.js', 'dist/client.cjs']) {
        try {
          const content = readFileSync(file, 'utf-8')
          if (!content.startsWith('"use client"')) {
            writeFileSync(file, '"use client";\n' + content)
          }
        } catch { /* ignore */ }
      }
      console.log('✓ Prepended "use client" to client barrel')
    },
  },
  // Views barrel — a single bundled file that re-exports all views via
  // subpath imports. This matches the pattern used by admin-theme's `./rsc`.
  // The server components inside each view import their `./client` siblings
  // which are emitted as separate files in the individual build below.
  {
    ...sharedConfig,
    // ESM only. The CJS barrel emitted `require('./views/X/index')`, which Node
    // resolves to the ESM `index.js` first (the package is `type: module`) and
    // throws ERR_REQUIRE_ESM — the `.cjs` siblings were unreachable anyway.
    // Payload 3 and Next are ESM-first, so there is nothing to keep here.
    format: ['esm'],
    external: [
      ...clientExternals,
      // Externalize all view individual files so the barrel just re-exports
      // them without bundling
      /^\.\/views\//,
    ],
    entry: { views: 'src/views.ts' },
  },
  // Individual view + component files — bundle:false preserves directory
  // structure so that relative imports like `./client` or
  // `../../components/TicketConversation/hooks/useTranslation` resolve
  // correctly at runtime.
  {
    ...sharedConfig,
    // ESM only (same reason as the views barrel). Declarations for these files are
    // emitted separately by `tsc -p tsconfig.types.json`: tsup's dts pass cannot
    // handle ~100 unbundled entries in reasonable time.
    format: ['esm'],
    dts: false,
    bundle: false,
    external: clientExternals,
    entry: [
      'src/views/**/*.tsx',
      'src/views/**/*.ts',
      'src/views/**/*.scss',
      'src/views/**/*.css',
      'src/views/**/*.json',
      'src/components/**/*.tsx',
      'src/components/**/*.ts',
      'src/components/**/*.json',
      'src/components/**/*.scss',
      'src/components/**/*.css',
      'src/styles/**/*.css',
      'src/styles/**/*.scss',
      // Isomorphic modules shared by the client views and the server bundle.
      // Emitted here too so that the relative imports from dist/views and
      // dist/components resolve at runtime.
      //
      // Miss one and nothing complains until a HOST application builds: `tsc`
      // and vitest both read `src/`, where the module exists, and tsup has no
      // reason to object either. `readSettings.ts` was the omission that shipped
      // — `views/shared/viewAccess.ts` imports a *value* from it, and a value
      // import survives compilation where an `import type` would have been
      // erased. `scripts/verify-dist-imports.mjs` now fails the build on it.
      'src/utils/features.ts',
      'src/utils/readSettings.ts',
      'src/utils/timeZone.ts',
      'src/utils/db.ts',
      'src/portal/attachmentUpload.ts',
      'src/utils/ticketTags.ts',
      'src/utils/channelRecipients.ts',
      '!src/**/*.d.ts',
    ],
    loader: {
      '.scss': 'copy',
      '.css': 'copy',
      '.json': 'copy',
    },
    esbuildOptions(options) {
      options.outbase = 'src'
    },
    onSuccess: async () => {
      const { readdirSync, readFileSync, writeFileSync, statSync } = await import('fs')
      const { join } = await import('path')

      // 1. Walk all .js files in dist and add .js extension to relative imports
      //    (required because tsup bundle:false doesn't add extensions on ESM import)
      function walkJs(dir: string, cb: (path: string) => void) {
        try {
          for (const f of readdirSync(dir)) {
            const p = join(dir, f)
            if (statSync(p).isDirectory()) { walkJs(p, cb); continue }
            if (p.endsWith('.js')) cb(p)
          }
        } catch { /* ignore */ }
      }

      function addJsExtensions(path: string) {
        try {
          const content = readFileSync(path, 'utf-8')
          // Match: import X from './path' or "./path" or '../path' (no extension)
          // Only for relative imports that don't already have an extension
          const fixed = content.replace(
            /((?:from|import)\s*['"])(\.\.?\/[^'"]+?)(['"])/g,
            (match, prefix, importPath, suffix) => {
              // Skip if already has extension
              if (/\.(js|jsx|mjs|cjs|css|scss|json)$/.test(importPath)) return match
              return `${prefix}${importPath}.js${suffix}`
            }
          )
          if (fixed !== content) writeFileSync(path, fixed)
        } catch { /* ignore */ }
      }

      walkJs('dist/views', addJsExtensions)
      walkJs('dist/components', addJsExtensions)
      walkJs('dist/utils', addJsExtensions)
      // Fix views.js barrel too
      try {
        addJsExtensions('dist/views.js')
        addJsExtensions('dist/views.cjs')
      } catch {}

      // 2. Prepend 'use client' to client files
      function processDir(dir: string, pattern: (file: string, path: string) => boolean) {
        try {
          // The entry type comes with the listing: no separate check before reading
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const file = entry.name
            const path = join(dir, file)
            if (entry.isDirectory()) {
              processDir(path, pattern)
              continue
            }
            if (!file.endsWith('.js')) continue
            if (!pattern(file, path)) continue
            const content = readFileSync(path, 'utf-8')
            if (!content.startsWith('"use client"')) {
              writeFileSync(path, '"use client";\n' + content)
            }
          }
        } catch { /* ignore */ }
      }
      processDir('dist/views', (f) => f === 'client.js')
      processDir('dist/views/shared', (f) =>
        f === 'ErrorBoundary.js' || f === 'Skeleton.js' || f === 'AdminViewHeader.js'
      )
      processDir('dist/components/TicketConversation', () => true)
      processDir('dist/components/RichTextEditor', () => true)
      console.log('✓ Fixed .js extensions + prepended "use client"')
    },
  },
])
