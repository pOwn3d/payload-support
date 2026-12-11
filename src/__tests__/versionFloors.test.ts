import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..', '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const pkg = JSON.parse(read('package.json'))

const ranges: Record<string, string> = {
  ...pkg.dependencies,
  ...pkg.peerDependencies,
  node: pkg.engines.node,
}

// For each declared range: the last version affected by a published advisory, and
// the first version that must stay installable.
const FLOORS: { name: string; affected: string[]; first: string; source: string }[] = [
  { name: 'payload', affected: ['3.89.0', '3.92.1', '3.93.0', '3.94.1'], first: '3.94.2', source: 'GHSA-2fff-q58h-cwj3, GHSA-5hq9-fw98-756c' },
  { name: '@payloadcms/next', affected: ['3.89.0', '3.92.1', '3.94.1'], first: '3.94.2', source: 'GHSA-34c4-77m3-2p2j' },
  { name: '@payloadcms/richtext-lexical', affected: ['3.92.1', '3.94.1'], first: '3.94.2', source: 'same line as payload' },
  { name: 'next', affected: ['15.2.9', '15.4.11', '16.3.8', '16.4.4'], first: '16.4.5', source: 'GHSA-2464-fhr4-w9xw, GHSA-pc58-hwjq-p385' },
  { name: 'react', affected: ['19.0.8', '19.1.9', '19.2.8', '19.3.0'], first: '19.0.9', source: 'GHSA-xqc2-xf4c-x3h3' },
  { name: 'react-dom', affected: ['19.0.8', '19.1.9', '19.2.8', '19.3.0'], first: '19.0.9', source: 'GHSA-xqc2-xf4c-x3h3' },
  { name: 'sanitize-html', affected: ['2.17.7', '2.18.0', '2.18.1'], first: '2.18.2', source: 'GHSA-8g6g-w2rq-xcmc, GHSA-2rjc-9xvg-45j7' },
  { name: 'node', affected: ['20.20.0', '22.23.5', '24.23.0', '25.9.0', '26.14.0'], first: '22.24.0', source: 'Node.js security releases of 2026-12-09' },
]

describe('declared version ranges', () => {
  it.each(FLOORS)('$name refuses affected versions ($source)', ({ name, affected, first }) => {
    const range = ranges[name]!
    for (const version of affected) {
      expect(semver.satisfies(version, range), `${name} ${range} accepts ${version}`).toBe(false)
    }
    expect(semver.satisfies(first, range), `${name} ${range} refuses ${first}`).toBe(true)
  })

  it('accept the patched release of every supported Node line', () => {
    for (const version of ['24.24.0', '26.15.0']) {
      expect(semver.satisfies(version, ranges.node!), version).toBe(true)
    }
  })

  it('are the ones the README states', () => {
    const readme = read('README.md')
    const cell = (range: string) => `\`${range.replaceAll('|', '\\|')}\``
    for (const [label, name] of [
      ['Node.js', 'node'],
      ['Payload', 'payload'],
      ['`@payloadcms/next`', '@payloadcms/next'],
      ['Next.js', 'next'],
      ['React / React DOM', 'react'],
      ['`@payloadcms/richtext-lexical`', '@payloadcms/richtext-lexical'],
    ] as const) {
      expect(readme).toContain(`| ${label} | ${cell(ranges[name]!)} |`)
    }
    expect(readme).toContain(`badge/payload-${encodeURIComponent(ranges.payload!)}-blue`)
    // From the floor, not the range string: the floor job pins this dependency.
    expect(readme).toContain(`\`sanitize-html\` (^${semver.minVersion(ranges['sanitize-html']!)!.version}, MIT)`)
  })
})

describe('CI at the declared floor', () => {
  const ci = read('.github/workflows/ci.yml')

  it('has a job on the lowest declared Node that installs the lowest declared versions', () => {
    const floorNode = semver.minVersion(pkg.engines.node)!.version
    expect(ci).toContain(`node-version: '${floorNode}'`)
    expect(ci).toContain('node scripts/pin-floor-versions.mjs')
  })

  it('pins every Payload package, Next, React and sanitize-html to their floor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'support-floor-'))
    try {
      copyFileSync(join(root, 'package.json'), join(dir, 'package.json'))
      execFileSync(process.execPath, [join(root, 'scripts', 'pin-floor-versions.mjs')], { cwd: dir, stdio: 'pipe' })
      const pinned = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const floor = (name: string) => semver.minVersion(ranges[name]!)!.version
      for (const name of Object.keys(pinned.devDependencies).filter((n) => n === 'payload' || n.startsWith('@payloadcms/'))) {
        expect(pinned.devDependencies[name], name).toBe(floor('payload'))
      }
      for (const name of ['next', 'react', 'react-dom']) {
        expect(pinned.devDependencies[name], name).toBe(floor(name))
      }
      expect(pinned.dependencies['sanitize-html']).toBe(floor('sanitize-html'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops on a range that states no version, instead of pinning nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'support-floor-'))
    try {
      const open = { ...pkg, peerDependencies: { ...pkg.peerDependencies, next: '*' } }
      writeFileSync(join(dir, 'package.json'), JSON.stringify(open))
      const run = spawnSync(process.execPath, [join(root, 'scripts', 'pin-floor-versions.mjs')], { cwd: dir })
      expect(run.status).not.toBe(0)
      expect(String(run.stderr)).toContain('No floor version in range: *')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Without GIT_*: a git hook or `git rebase -x` exports GIT_DIR, which wins over
// `cwd`, so the scenarios below would commit into the repository running them.
const envWithoutGit = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) as NodeJS.ProcessEnv

function gitIn(cwd: string, ...args: string[]): string {
  const config = ['user.name=t', 'user.email=t@example.com', 'commit.gpgsign=false', 'core.hooksPath=/dev/null']
  return execFileSync('git', [...config.flatMap((c) => ['-c', c]), ...args], { cwd, env: envWithoutGit(), stdio: 'pipe' }).toString()
}

describe('published package', () => {
  it('leaves the CI-only pinning script out', () => {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, stdio: 'pipe' })
    // npm 12 keys the report by package name instead of returning an array.
    const report = Object.values(JSON.parse(out.toString()) as Record<string, { files: { path: string }[] }>)[0]!
    const files = report.files.map((f) => f.path)
    expect(files).toContain('scripts/uninstall.mjs')
    expect(files).not.toContain('scripts/pin-floor-versions.mjs')
    // `npm pack` takes seconds on a busy machine: longer than the default timeout.
  }, 30_000)
})

describe('publish workflow', () => {
  const workflow = read('.github/workflows/publish.yml')
  const STEP = 'Guard - release tag on main'

  it('cannot be started by hand', () => {
    expect(workflow).not.toMatch(/^\s*workflow_dispatch:/m)
  })

  it('runs the guard on a full history, before anything is installed', () => {
    expect(workflow).toContain('fetch-depth: 0')
    expect(workflow.indexOf(STEP)).toBeGreaterThan(-1)
    expect(workflow.indexOf(STEP)).toBeLessThan(workflow.indexOf('pnpm install'))
  })

  /** Runs the guard step in a throwaway repository and returns its exit status per case. */
  function runGuardScenario() {
    const block = new RegExp(`- name: ${STEP}\\n\\s+run: \\|\\n((?: {10}.*\\n)+)`).exec(workflow)
    expect(block, 'guard step').not.toBeNull()
    const script = block![1]!.replace(/^ {10}/gm, '')

    const dir = mkdtempSync(join(tmpdir(), 'support-release-'))
    const git = (...args: string[]) => gitIn(dir, ...args)
    const guard = (ref: string) =>
      spawnSync('bash', ['-e', '-c', script], { cwd: dir, env: { ...envWithoutGit(), GITHUB_REF: ref } }).status
    try {
      git('init', '-q', '-b', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'on main')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      const tagOnMain = guard('refs/tags/v1.0.0')
      const branch = guard('refs/heads/main')
      const otherTag = guard('refs/tags/test')
      git('checkout', '-q', '-b', 'side')
      git('commit', '-q', '--allow-empty', '-m', 'not on main')
      return { tagOnMain, branch, otherTag, tagOffMain: guard('refs/tags/v1.0.1') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('lets through a v* tag on main only', () => {
    const status = runGuardScenario()
    expect(status.tagOnMain).toBe(0)
    expect(status.branch).not.toBe(0)
    expect(status.otherTag).not.toBe(0)
    expect(status.tagOffMain).not.toBe(0)
  })

  // A git hook or `git rebase -x` exports GIT_DIR, which wins over `cwd`. The
  // repository it names here is a second throwaway one, never a real one.
  it('leaves the repository named by GIT_DIR untouched', () => {
    const witness = mkdtempSync(join(tmpdir(), 'support-witness-'))
    const saved = process.env.GIT_DIR
    const state = () => gitIn(witness, 'for-each-ref') + gitIn(witness, 'symbolic-ref', 'HEAD')
    try {
      gitIn(witness, 'init', '-q', '-b', 'work')
      gitIn(witness, 'commit', '-q', '--allow-empty', '-m', 'witness')
      const before = state()

      process.env.GIT_DIR = join(witness, '.git')
      const status = runGuardScenario()
      delete process.env.GIT_DIR

      expect(state()).toBe(before)
      expect(status.tagOnMain).toBe(0)
      expect(status.tagOffMain).not.toBe(0)
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved
      rmSync(witness, { recursive: true, force: true })
    }
  })
})

describe('test configurations', () => {
  // Outside production Payload spawns a detached `generate:types` on start-up.
  it('turn Payload type generation off wherever they build a config', () => {
    const dir = join(root, 'src', '__tests__')
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f))
    const building = files.filter((f) => /await buildConfig\(/.test(readFileSync(join(dir, f), 'utf8')))
    expect(building.length).toBeGreaterThan(0)
    for (const f of building) {
      expect(readFileSync(join(dir, f), 'utf8'), f).toContain('autoGenerate: false')
    }
  })
})
