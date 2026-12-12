// argus install, update and remove, against module repositories made here: git repositories under test/.tmp, a
// commit and a tag v<version> per version. No network: a source is a repository's path.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { parseSource } from '../cli/src/install.ts'

const ARGUS = path.join(import.meta.dirname, '..', 'cli', 'src', 'main.ts')
const TMP = path.join(import.meta.dirname, '.tmp')
// A command still running after this is killed, and its test fails.
const CHILD_DEADLINE_MS = 20000

interface Result {
  code: number | null
  stdout: string
  stderr: string
}

const children = new Set<ReturnType<typeof spawn>>()
afterEach(() => {
  for (const child of children) child.kill('SIGKILL')
  children.clear()
})

// The environment of an argus run for the config dir/argus.config.json: a home and state of its own, no colour, and
// no core to update (the checkout the tests run from is never moved) unless `core` names a repository made here.
function envFor(dir: string, core = ''): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: path.join(dir, 'home'),
    XDG_CONFIG_HOME: path.join(dir, 'config-home'),
    XDG_STATE_HOME: path.join(dir, 'xdg'),
    ARGUS_CONFIG: path.join(dir, 'argus.config.json'),
    ARGUS_CORE_DIR: core,
  }
  delete env.FORCE_COLOR
  return env
}

// `argus ...args` with that environment.
function argus(args: string[], dir: string, core = ''): Promise<Result> {
  const env = envFor(dir, core)
  const child = spawn(process.execPath, [ARGUS, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  const out = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (d: string) => (out.stdout += d))
  child.stderr.setEncoding('utf8').on('data', (d: string) => (out.stderr += d))
  const deadline = setTimeout(() => {
    out.stderr += `\n[test: still running after ${CHILD_DEADLINE_MS} ms, killed]\n`
    child.kill('SIGKILL')
  }, CHILD_DEADLINE_MS)
  return new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(deadline)
      children.delete(child)
      resolve({ code, ...out })
    })
  })
}

// A folder with a config whose modules folder is its own, empty, and whose server would take any free port.
function fresh(): string {
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP, 'install-'))
  const config = { listen: { port: 0 }, stateDir: path.join(dir, 'state'), modulesDir: path.join(dir, 'modules') }
  fs.writeFileSync(path.join(dir, 'argus.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  return dir
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}
const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'pipe' })

interface Version {
  version: string
  needs?: Record<string, string>
  core?: string
  code?: string // index.ts
  tag?: boolean // default true
}

// Commits a version of the module in its repository, and tags it v<version>.
function release(repo: string, name: string, v: Version): void {
  const pkg = {
    name: `argus-${name}`,
    version: v.version,
    description: `the ${name} test module`,
    private: true,
    type: 'module',
    argus: { name, core: v.core ?? '*', needs: { modules: v.needs ?? {} } },
  }
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  fs.writeFileSync(path.join(repo, 'index.ts'), v.code ?? 'export default async () => {}\n')
  fs.writeFileSync(path.join(repo, 'MODULE.md'), `# ${name}\n`)
  git(['add', '-A'], repo)
  git(['commit', '--quiet', '--allow-empty', '-m', `${name} ${v.version}`], repo)
  if (v.tag !== false) git(['tag', `v${v.version}`], repo)
}

// A module's repository under `dir`, with these versions in order.
function repository(dir: string, name: string, versions: Version[]): string {
  const repo = path.join(dir, 'repos', name)
  fs.mkdirSync(repo, { recursive: true })
  git(['init', '--quiet', '-b', 'main'], repo)
  for (const v of versions) release(repo, name, v)
  return repo
}

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'))
const versionIn = (dir: string, name: string): string =>
  readJson(path.join(dir, 'modules', name, 'package.json')).version
const sourceIn = (dir: string, name: string): unknown =>
  readJson(path.join(dir, 'argus.config.json')).modules?.[name]?.source
// The modules folder holds only modules: no clone or old copy left behind.
const leftovers = (dir: string) =>
  fs.existsSync(path.join(dir, 'modules'))
    ? fs.readdirSync(path.join(dir, 'modules')).filter((f) => f.startsWith('.'))
    : []

test('a source: owner/repo is GitHub over ssh; a version, a range or a branch after @; a path is made absolute', () => {
  assert.deepEqual(parseSource('hundredeyed/argus-journal'), {
    text: 'hundredeyed/argus-journal',
    url: 'git@github.com:hundredeyed/argus-journal.git',
    owner: 'hundredeyed',
    want: { kind: 'latest' },
  })
  assert.deepEqual(parseSource('hundredeyed/argus-journal@v0.1.0').want, { kind: 'exact', version: '0.1.0' })
  assert.deepEqual(parseSource('hundredeyed/argus-journal@^0.1').want, { kind: 'range', range: '^0.1' })
  assert.deepEqual(parseSource('hundredeyed/argus-journal@feat/x').want, { kind: 'ref', ref: 'feat/x' })
  const ssh = parseSource('git@github.com:hundredeyed/argus-journal.git@~0.1.2')
  assert.equal(ssh.url, 'git@github.com:hundredeyed/argus-journal.git')
  assert.deepEqual(ssh.want, { kind: 'range', range: '~0.1.2' })
  assert.equal(parseSource('git@github.com:hundredeyed/argus-journal.git').want.kind, 'latest')
  assert.equal(parseSource('https://example.com/x/argus-a.git@main').url, 'https://example.com/x/argus-a.git')
  const local = parseSource('./repos/a@0.2.0', '/work')
  assert.equal(local.url, '/work/repos/a')
  assert.equal(local.text, '/work/repos/a@0.2.0')
  assert.throws(() => parseSource('journal'), /names no repository/)
  assert.throws(() => parseSource('hundredeyed/argus-journal@'), /ends in @/)
})

test('install takes the newest version, records where it came from, and argus modules shows it', async () => {
  const dir = fresh()
  const repo = repository(dir, 'base', [{ version: '0.1.0' }, { version: '0.2.0' }])
  const r = await argus(['install', repo], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /✓ installed base 0\.2\.0 from /)
  assert.match(r.stdout, /it keeps the module contract/)
  assert.equal(versionIn(dir, 'base'), '0.2.0')
  assert.equal(sourceIn(dir, 'base'), repo)
  assert.deepEqual(leftovers(dir), [])

  const listed = await argus(['modules', '--json'], dir)
  const base = JSON.parse(listed.stdout).modules.find((m: { name: string }) => m.name === 'base')
  assert.equal(base.version, '0.2.0')
  assert.equal(base.source, repo)
  assert.match((await argus(['modules'], dir)).stdout, /SOURCE/)
})

test('@version pins a module, @range takes the newest in it; update leaves the first and keeps the second in range', async () => {
  const dir = fresh()
  const ranged = repository(dir, 'ranged', [{ version: '0.1.0' }, { version: '0.1.1' }, { version: '0.2.0' }])
  const pinned = repository(dir, 'pinned', [{ version: '0.1.0' }, { version: '0.2.0' }])
  assert.equal((await argus(['install', `${ranged}@^0.1`], dir)).code, 0)
  assert.equal(versionIn(dir, 'ranged'), '0.1.1')
  assert.equal(sourceIn(dir, 'ranged'), `${ranged}@^0.1`)
  assert.equal((await argus(['install', `${pinned}@0.1.0`], dir)).code, 0)
  assert.equal(versionIn(dir, 'pinned'), '0.1.0')

  const r = await argus(['update'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /pinned\s+0\.1\.0\s+0\.1\.0\s+pinned at 0\.1\.0/)
  assert.match(r.stdout, /ranged\s+0\.1\.1\s+0\.2\.0\s+stays at 0\.1\.1/)
  assert.match(r.stdout, /└ 0\.2\.0 is outside .*@\^0\.1/)
  assert.equal(versionIn(dir, 'ranged'), '0.1.1')

  const missing = await argus(['install', `${pinned}@0.9.0`], dir)
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /has no version 0\.9\.0 \(a tag v0\.9\.0\): it has 0\.2\.0, 0\.1\.0/)
})

test('install refuses a module whose needs are not installed, and one this core cannot run, leaving nothing', async () => {
  const dir = fresh()
  const dep = repository(dir, 'dep', [{ version: '0.1.0', needs: { base: '^0.1.0' } }])
  const r = await argus(['install', dep], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /cannot install .*: 0\.1\.0: dep 0\.1\.0 needs base \^0\.1\.0, which is not installed/)

  const future = repository(dir, 'future', [{ version: '1.0.0', core: '^99.0.0' }])
  const f = await argus(['install', future], dir)
  assert.equal(f.code, 1)
  assert.match(f.stderr, /future 1\.0\.0 needs argus \^99\.0\.0, this argus is /)
  assert.deepEqual(leftovers(dir), [])
  assert.equal(fs.existsSync(path.join(dir, 'modules', 'dep')), false)
  assert.equal(readJson(path.join(dir, 'argus.config.json')).modules, undefined)
})

test('install takes an older version when the newest would not fit, and says why', async () => {
  const dir = fresh()
  const repo = repository(dir, 'base', [{ version: '0.1.0' }, { version: '0.2.0', core: '^99.0.0' }])
  const r = await argus(['install', repo], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /installed base 0\.1\.0/)
  assert.match(r.stdout, /! 0\.2\.0 not taken: base 0\.2\.0 needs argus \^99\.0\.0/)
})

test('update moves a module only as far as the modules that need it allow, and moves two together when it must', async () => {
  const dir = fresh()
  const base = repository(dir, 'base', [{ version: '0.1.0' }])
  const dep = repository(dir, 'dep', [{ version: '0.1.0', needs: { base: '^0.1.0' } }])
  assert.equal((await argus(['install', base], dir)).code, 0)
  assert.equal((await argus(['install', dep], dir)).code, 0)
  release(base, 'base', { version: '0.1.1' })
  release(base, 'base', { version: '0.2.0' })

  // A version that would break dep is not installed by hand either.
  const forced = await argus(['install', `${base}@0.2.0`], dir)
  assert.equal(forced.code, 1)
  assert.match(forced.stderr, /dep needs base \^0\.1\.0: 0\.2\.0 would break it/)

  const dry = await argus(['update', '--dry-run'], dir)
  assert.equal(dry.code, 0, dry.stderr)
  assert.match(dry.stdout, /base\s+0\.1\.0\s+0\.2\.0\s+would update to 0\.1\.1/)
  assert.match(dry.stdout, /└ dep needs base \^0\.1\.0: 0\.2\.0 would break it/)
  assert.match(dry.stdout, /nothing was changed/)
  assert.equal(versionIn(dir, 'base'), '0.1.0')

  const r = await argus(['update'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /base\s+0\.1\.0\s+0\.2\.0\s+updated to 0\.1\.1/)
  assert.match(r.stdout, /dep\s+0\.1\.0\s+0\.1\.0\s+up to date/)
  assert.equal(versionIn(dir, 'base'), '0.1.1')

  // dep 0.2.0 takes only base 0.2: neither can move alone, both move together.
  release(dep, 'dep', { version: '0.2.0', needs: { base: '^0.2.0' } })
  const both = await argus(['update'], dir)
  assert.equal(both.code, 0, both.stderr)
  assert.match(both.stdout, /base\s+0\.1\.1\s+0\.2\.0\s+updated to 0\.2\.0/)
  assert.match(both.stdout, /dep\s+0\.1\.0\s+0\.2\.0\s+updated to 0\.2\.0/)
  assert.equal(versionIn(dir, 'base'), '0.2.0')
  assert.equal(versionIn(dir, 'dep'), '0.2.0')

  // Named alone, a module does not take the other along: it stays, and says why.
  release(base, 'base', { version: '0.3.0' })
  release(dep, 'dep', { version: '0.3.0', needs: { base: '^0.3.0' } })
  const alone = await argus(['update', 'base'], dir)
  assert.equal(alone.code, 0, alone.stderr)
  assert.match(alone.stdout, /base\s+0\.2\.0\s+0\.3\.0\s+stays at 0\.2\.0/)
  assert.match(alone.stdout, /└ dep needs base \^0\.2\.0: 0\.3\.0 would break it/)
  assert.equal(versionIn(dir, 'base'), '0.2.0')
})

test('a version that breaks the module contract is not installed, and the one before stays', async () => {
  const dir = fresh()
  const repo = repository(dir, 'base', [{ version: '0.1.0' }])
  assert.equal((await argus(['install', repo], dir)).code, 0)
  release(repo, 'base', { version: '0.2.0', code: "export default async () => { throw new Error('boom') }\n" })
  const r = await argus(['install', repo], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /base 0\.2\.0 breaks the module contract, so it was not installed: .*boom/)
  assert.equal(versionIn(dir, 'base'), '0.1.0')
  assert.deepEqual(leftovers(dir), [])

  const u = await argus(['update'], dir)
  assert.equal(u.code, 1)
  assert.match(u.stderr, /base 0\.2\.0 breaks the module contract .*: nothing was updated/)
  assert.equal(versionIn(dir, 'base'), '0.1.0')
})

test('remove refuses a module another needs, and one argus did not install; it removes one with its entry', async () => {
  const dir = fresh()
  const base = repository(dir, 'base', [{ version: '0.1.0' }])
  const dep = repository(dir, 'dep', [{ version: '0.1.0', needs: { base: '^0.1.0' } }])
  assert.equal((await argus(['install', base], dir)).code, 0)
  assert.equal((await argus(['install', dep], dir)).code, 0)

  const needed = await argus(['remove', 'base'], dir)
  assert.equal(needed.code, 1)
  assert.match(needed.stderr, /dep needs base: remove it first/)

  fs.mkdirSync(path.join(dir, 'modules', 'local'))
  const local = await argus(['remove', 'local'], dir)
  assert.equal(local.code, 1)
  assert.match(local.stderr, /local was not installed with argus install/)

  for (const name of ['dep', 'base']) {
    const r = await argus(['remove', name], dir)
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`✓ removed ${name} `))
    assert.equal(fs.existsSync(path.join(dir, 'modules', name)), false)
  }
  assert.deepEqual(readJson(path.join(dir, 'argus.config.json')).modules, {})
})

test('install alone puts back every module the config records, each after the modules it needs', async () => {
  const dir = fresh()
  // alpha sorts first but needs omega: it waits for it.
  const omega = repository(dir, 'omega', [{ version: '0.1.0' }])
  const alpha = repository(dir, 'alpha', [{ version: '0.1.0', needs: { omega: '^0.1.0' } }])
  assert.equal((await argus(['install', omega], dir)).code, 0)
  assert.equal((await argus(['install', alpha], dir)).code, 0)
  fs.rmSync(path.join(dir, 'modules'), { recursive: true })

  const r = await argus(['install'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(versionIn(dir, 'alpha'), '0.1.0')
  assert.equal(versionIn(dir, 'omega'), '0.1.0')
  const again = await argus(['install'], dir)
  assert.match(again.stdout, /every module the config names a source for is installed/)
})

test('update follows a branch when a repository has no versions, and leaves a clone with changes of its own', async () => {
  const dir = fresh()
  const repo = repository(dir, 'edge', [{ version: '0.1.0', tag: false }])
  const r = await argus(['install', repo], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /installed edge 0\.1\.0 \(main [0-9a-f]+\)/)
  release(repo, 'edge', { version: '0.1.1', tag: false })
  const u = await argus(['update'], dir)
  assert.equal(u.code, 0, u.stderr)
  assert.match(u.stdout, /edge\s+0\.1\.0\s+main [0-9a-f]+\s+updated to main [0-9a-f]+/)
  assert.equal(versionIn(dir, 'edge'), '0.1.1')

  fs.appendFileSync(path.join(dir, 'modules', 'edge', 'index.ts'), '// mine\n')
  release(repo, 'edge', { version: '0.1.2', tag: false })
  const changed = await argus(['update'], dir)
  assert.match(changed.stdout, /edge\s+0\.1\.1\s+.*has local changes: not updated/)
  assert.equal(versionIn(dir, 'edge'), '0.1.1')
})

// ---- The core's own checkout

// The core's lock file as npm writes it for a package without packages.
const lockOf = (version: string) =>
  `${JSON.stringify({ name: 'argus-core-test', version, lockfileVersion: 3, requires: true, packages: { '': { name: 'argus-core-test', version } } }, null, 2)}\n`

// Commits a version of a made-up core in its repository: only what argus update reads of one.
function coreRelease(origin: string, version: string, more: Record<string, string> = {}): void {
  const pkg = { name: 'argus-core-test', version, private: true }
  fs.writeFileSync(path.join(origin, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  fs.writeFileSync(path.join(origin, 'package-lock.json'), lockOf(version))
  for (const [file, text] of Object.entries(more)) fs.writeFileSync(path.join(origin, file), text)
  git(['add', '-A'], origin)
  git(['commit', '--quiet', '-m', `core ${version}`], origin)
}

// A made-up core: its repository, and a checkout of it that follows the repository's branch, as a server has one.
function coreCheckout(dir: string, version: string): { origin: string; core: string } {
  const origin = path.join(dir, 'repos', 'core')
  fs.mkdirSync(origin, { recursive: true })
  git(['init', '--quiet', '-b', 'main'], origin)
  coreRelease(origin, version)
  const core = path.join(dir, 'core')
  git(['clone', '--quiet', origin, core], dir)
  return { origin, core }
}

const head = (repo: string): string => git(['rev-parse', 'HEAD'], repo).toString().trim()

interface Report {
  dryRun: boolean
  changed: boolean
  core: { now: string; commit: string; latest: string; latestCommit: string; result: string; notes: string[] } | null
  modules: { name: string; now: string; latest: string; to: string | null; result: string; notes: string[] }[]
}

test('update moves argus itself along its branch, with the modules that need the new one, or holds it back', async () => {
  const dir = fresh()
  const { origin, core } = coreCheckout(dir, '0.1.0')
  // A module that takes this argus and not the one to come.
  const repo = repository(dir, 'old', [{ version: '0.1.0', core: '<50.0.0' }])
  assert.equal((await argus(['install', repo], dir)).code, 0)

  // Level with its branch: nothing to take, and a module named leaves the core out.
  const level = await argus(['update', '--dry-run', '--json'], dir, core)
  assert.equal(level.code, 0, level.stderr)
  const first: Report = JSON.parse(level.stdout)
  assert.equal(first.changed, false)
  assert.deepEqual(first.core, {
    now: '0.1.0',
    commit: head(core).slice(0, 7),
    latest: '0.1.0',
    latestCommit: head(core).slice(0, 7),
    result: 'current',
    notes: [],
  })
  assert.deepEqual(first.modules, [
    { name: 'old', now: '0.1.0', latest: '0.1.0', to: null, result: 'current', notes: [] },
  ])
  assert.equal((JSON.parse((await argus(['update', 'old', '--json'], dir, core)).stdout) as Report).core, null)

  // The branch moves to an argus the module does not take: the core stays, and says who holds it.
  coreRelease(origin, '99.0.0')
  const held = await argus(['update'], dir, core)
  assert.equal(held.code, 0, held.stderr)
  assert.match(held.stdout, /\(argus\)\s+0\.1\.0 [0-9a-f]+\s+99\.0\.0 [0-9a-f]+\s+stays at 0\.1\.0/)
  assert.match(held.stdout, /└ old 0\.1\.0 needs argus <50\.0\.0, argus would be 99\.0\.0/)
  assert.equal(readJson(path.join(core, 'package.json')).version, '0.1.0')

  // A module the config disables holds nothing back; enabled again, it does.
  assert.equal((await argus(['disable', 'old'], dir)).code, 0)
  const free: Report = JSON.parse((await argus(['update', '--dry-run', '--json'], dir, core)).stdout)
  assert.equal(free.core?.result, 'update')
  assert.equal(free.changed, true)
  assert.equal((await argus(['enable', 'old'], dir)).code, 0)

  // A version of the module the new argus runs too: the core moves, and the module with it. (The check after the
  // move is made by the argus the test runs, not the made-up one, so the version takes both.) npm has written the lock
  // file meanwhile, as it does on a server; that does not stop the move.
  release(repo, 'old', { version: '0.2.0', core: '*' })
  fs.appendFileSync(path.join(core, 'package-lock.json'), '\n')
  const dry = await argus(['update', '--dry-run'], dir, core)
  assert.match(dry.stdout, /\(argus\)\s+0\.1\.0 [0-9a-f]+\s+99\.0\.0 [0-9a-f]+\s+would update to 99\.0\.0/)
  assert.match(dry.stdout, /old\s+0\.1\.0\s+0\.2\.0\s+would update to 0\.2\.0/)
  assert.equal(head(core) === head(origin), false)
  const both = await argus(['update', '--json'], dir, core)
  assert.equal(both.code, 0, both.stderr)
  const moved: Report = JSON.parse(both.stdout)
  assert.equal(moved.changed, true)
  assert.equal(moved.core?.result, 'update')
  assert.deepEqual(moved.modules, [
    { name: 'old', now: '0.1.0', latest: '0.2.0', to: '0.2.0', result: 'update', notes: [] },
  ])
  assert.equal(head(core), head(origin))
  assert.equal(readJson(path.join(core, 'package.json')).version, '99.0.0')
  assert.equal(versionIn(dir, 'old'), '0.2.0')
})

test('an update of argus goes back with the modules when one breaks the contract, and leaves changes of its own', async () => {
  const dir = fresh()
  const { origin, core } = coreCheckout(dir, '0.1.0')
  const repo = repository(dir, 'base', [{ version: '0.1.0' }])
  assert.equal((await argus(['install', repo], dir)).code, 0)
  const before = head(core)

  // The new version of the module does not start: nothing stays moved, the core neither.
  coreRelease(origin, '0.1.1')
  release(repo, 'base', { version: '0.2.0', code: 'export default async () => { throw new Error("no") }\n' })
  const broken = await argus(['update'], dir, core)
  assert.equal(broken.code, 1)
  assert.match(broken.stderr, /argus 0\.1\.1 [0-9a-f]+ with these updates breaks the module contract \(base: /)
  assert.match(broken.stderr, /nothing was updated/)
  assert.equal(head(core), before)
  assert.equal(readJson(path.join(core, 'package.json')).version, '0.1.0')
  assert.equal(versionIn(dir, 'base'), '0.1.0')

  // Changes of its own in a file the update brings: the core is left as it is, and says where.
  coreRelease(origin, '0.1.2', { 'notes.txt': 'theirs\n' })
  git(['pull', '--quiet'], core)
  coreRelease(origin, '0.1.3', { 'notes.txt': 'theirs, again\n' })
  fs.writeFileSync(path.join(core, 'notes.txt'), 'mine\n')
  const mine = await argus(['update', 'base', '--dry-run'], dir, core)
  assert.equal(mine.code, 0, mine.stderr)
  const changed = await argus(['update', '--dry-run'], dir, core)
  assert.match(changed.stdout, /\(argus\)\s+0\.1\.2 [0-9a-f]+\s+0\.1\.3 [0-9a-f]+\s+has local changes: not updated/)
  assert.match(changed.stdout, /└ it has changes of its own in notes\.txt/)

  // A commit checked out, not a branch: it follows nothing.
  git(['checkout', '--quiet', '--', 'notes.txt'], core)
  git(['checkout', '--quiet', '--detach'], core)
  const pinned = await argus(['update', '--dry-run'], dir, core)
  assert.match(pinned.stdout, /\(argus\)\s+0\.1\.2 [0-9a-f]+\s+0\.1\.2 [0-9a-f]+\s+follows no branch: not updated/)
})

// ---- A running server, updating itself

// A module whose one route says which version of it runs.
const SAYS = (version: string) =>
  `export default async (app) => {
  app.get('/which', { schema: { description: 'Which version runs.' } }, async () => ({ version: '${version}' }))
}\n`

test('a running server updates itself when asked, and restarts in place to run what moved', async () => {
  const dir = fresh()
  const { origin, core } = coreCheckout(dir, '0.1.0')
  const repo = repository(dir, 'base', [{ version: '0.1.0', code: SAYS('0.1.0') }])
  assert.equal((await argus(['install', repo], dir)).code, 0)
  const token = (await argus(['token'], dir)).stdout.trim()

  const server = spawn(process.execPath, [ARGUS, 'serve'], {
    cwd: dir,
    env: envFor(dir, core),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(server)
  const out = { stdout: '', stderr: '' }
  server.stdout.setEncoding('utf8').on('data', (d: string) => (out.stdout += d))
  server.stderr.setEncoding('utf8').on('data', (d: string) => (out.stderr += d))
  // The port of the nth start: each start of the server logs one `listening` line.
  const listened = async (nth: number): Promise<number> => {
    const deadline = Date.now() + CHILD_DEADLINE_MS
    for (;;) {
      const ports = out.stdout
        .split('\n')
        .filter((line) => line.includes('"listening"'))
        .map((line) => JSON.parse(line).port as number)
      const port = ports[nth - 1]
      if (port !== undefined) return port
      assert.equal(server.exitCode, null, `the server exited: ${out.stderr}\n${out.stdout}`)
      assert.ok(Date.now() < deadline, `start ${nth} of the server was not seen: ${out.stderr}\n${out.stdout}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const ask = async (port: number, url: string, method = 'GET'): Promise<{ status: number; body: any }> => {
    const answer = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    return { status: answer.status, body: await answer.json() }
  }
  // GET /core/updates once its check has ended.
  const checked = async (port: number, query = ''): Promise<any> => {
    let { body } = await ask(port, `/core/updates${query}`)
    const deadline = Date.now() + CHILD_DEADLINE_MS
    while (body.checking === true || body.checkedAt === null) {
      assert.ok(Date.now() < deadline, `the check did not end: ${JSON.stringify(body)}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
      ;({ body } = await ask(port, '/core/updates'))
    }
    return body
  }

  const first = await listened(1)
  const level = await checked(first)
  assert.equal(level.error, null)
  assert.equal(level.available, false)
  assert.equal(level.core.result, 'current')
  assert.equal(level.last, null)
  assert.deepEqual((await ask(first, '/api/base/which')).body, { version: '0.1.0' })

  // Both repositories move on; the server finds it when a check is asked for.
  release(repo, 'base', { version: '0.2.0', code: SAYS('0.2.0') })
  coreRelease(origin, '0.1.1')
  const found = await checked(first, '?refresh=true')
  assert.equal(found.available, true)
  assert.equal(found.core.result, 'update')
  assert.equal(found.core.latest, '0.1.1')
  assert.deepEqual(
    found.modules.map((m: any) => [m.name, m.now, m.to, m.result]),
    [['base', '0.1.0', '0.2.0', 'update']],
  )

  // Asked to update, it moves both and starts again in the same process, running the module's new version.
  const { pid } = server
  assert.deepEqual(await ask(first, '/core/update', 'POST'), { status: 202, body: { started: true } })
  const second = await listened(2)
  assert.equal(server.pid, pid)
  assert.equal(server.exitCode, null)
  assert.deepEqual((await ask(second, '/api/base/which')).body, { version: '0.2.0' })
  assert.equal(head(core), head(origin))
  const after = await checked(second)
  assert.equal(after.updating, false)
  assert.equal(after.available, false)
  assert.equal(after.last.ok, true)
  assert.equal(after.last.restarted, true)
  assert.deepEqual(
    after.last.moved.map((m: any) => [m.core, m.name, m.to.split(' ')[0]]),
    [
      [true, 'argus', '0.1.1'],
      [false, 'base', '0.2.0'],
    ],
  )

  // Asked again with nothing to take, it stays as it is; a restart alone can be asked for too.
  assert.equal((await ask(second, '/core/update', 'POST')).status, 202)
  const deadline = Date.now() + CHILD_DEADLINE_MS
  for (;;) {
    const { body } = await ask(second, '/core/updates')
    if (body.updating === false && body.last.restarted === false) break
    assert.ok(Date.now() < deadline, `the second update did not end: ${JSON.stringify(body)}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.deepEqual(await ask(second, '/core/restart', 'POST'), { status: 202, body: { restarting: true } })
  const third = await listened(3)
  assert.equal((await ask(third, '/core/status')).status, 200)
  assert.equal(server.pid, pid)

  // It still stops as a server does.
  const stopped = new Promise<number | null>((resolve) => server.on('close', resolve))
  server.kill('SIGTERM')
  assert.equal(await stopped, 0, out.stderr)
  children.delete(server)
})
