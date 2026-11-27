// `argus install`, `argus update` and `argus remove`: modules kept in git repositories of their own and cloned into
// the modules folder, as vim's plugins are cloned into pack/. A module's versions are its repository's tags (v0.2.0,
// the version in its package.json at that tag). The config records where each module came from and which versions it
// may have (modules.<name>.source), so `argus install` alone puts back every module it names.
//
// Nothing is installed or updated that would break what is there: a version is taken only when this core is one its
// argus.core takes in, the modules it needs are there in versions it takes, and every module that needs it takes its
// version. A newer version that fails one of these is left, and the command says which and why.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import semver from 'semver'

import { readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import { findModules, readModuleAt } from '../../src/manifest.ts'
import { CORE_VERSION } from '../../src/resolve.ts'
import { checkModules } from './check.ts'
import { editConfig, isObject } from './configfile.ts'
import type { Obj } from './configfile.ts'
import { applyToServer } from './drift.ts'
import { git, gitOk, installPackages } from './git.ts'
import { CliError, paint, print, table, tilde } from './output.ts'
import type { Cell } from './output.ts'

// ---- Where a module comes from

// The versions a source asks for: the newest there is, exactly one (pinned), the newest in a range, or a branch, tag
// or commit of git's own.
type Want =
  | { kind: 'latest' }
  | { kind: 'exact'; version: string }
  | { kind: 'range'; range: string }
  | { kind: 'ref'; ref: string }

export interface Source {
  text: string // as the config records it
  url: string // what git clones
  owner: string | null // the GitHub owner of a shorthand: where the modules it needs are looked for
  want: Want
}

// owner/repo[@version], a GitHub repository. Over ssh: that reaches a private repository with the user's keys.
const SHORTHAND = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:@(.*))?$/
const URL_LIKE = /^(?:(?:https?|ssh|git|file):\/\/|[^@/\s]+@[^:/\s]+:)/

// What follows the @ of a source.
function wantOf(ref: string | undefined, text: string): Want {
  if (ref === undefined) return { kind: 'latest' }
  if (ref === '') throw new CliError(`"${text}" ends in @: put a version, a range or a branch after it`)
  const exact = semver.valid(semver.clean(ref) ?? '')
  if (exact !== null) return { kind: 'exact', version: exact }
  if (semver.validRange(ref) !== null) return { kind: 'range', range: ref }
  return { kind: 'ref', ref }
}

// owner/repo, a git URL (https://, ssh://, file://, git@host:path) or a path (/..., ./..., ../...), each with an
// optional @version, @range or @branch. A path is recorded absolute.
export function parseSource(text: string, cwd = process.cwd()): Source {
  const trimmed = text.trim()
  const short = trimmed.includes(':') ? null : SHORTHAND.exec(trimmed)
  if (short !== null) {
    const [, owner = '', repo = '', ref] = short
    const name = repo.replace(/\.git$/, '')
    return { text: trimmed, url: `git@github.com:${owner}/${name}.git`, owner, want: wantOf(ref, trimmed) }
  }
  // The version is after the last @ that follows the path: the @ of git@host: comes before it.
  const at = trimmed.lastIndexOf('@')
  const hasRef = at > Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf(':'))
  const base = hasRef ? trimmed.slice(0, at) : trimmed
  const ref = hasRef ? trimmed.slice(at + 1) : undefined
  const isPath = base.startsWith('/') || base.startsWith('./') || base.startsWith('../')
  if (!isPath && !URL_LIKE.test(base)) {
    throw new CliError(`"${text}" names no repository: write owner/repo (on GitHub), a git URL, or a path`)
  }
  const url = isPath ? path.resolve(cwd, base) : base
  return { text: ref === undefined ? url : `${url}@${ref}`, url, owner: null, want: wantOf(ref, trimmed) }
}

// ---- The versions in a repository

interface Release {
  version: string
  tag: string
}

// The tags that are versions (v1.2.3 or 1.2.3), newest first.
async function releases(dir: string): Promise<Release[]> {
  const byVersion = new Map<string, string>()
  for (const tag of (await git(['tag', '--list'], dir)).split('\n')) {
    const version = semver.valid(tag.replace(/^v/, ''))
    if (version === null || (tag !== version && tag !== `v${version}`)) continue
    if (!byVersion.has(version) || tag.startsWith('v')) byVersion.set(version, tag)
  }
  return [...byVersion]
    .map(([version, tag]) => ({ version, tag }))
    .toSorted((a, b) => semver.rcompare(a.version, b.version))
}

const listed = (all: Release[]): string =>
  all.length === 0 ? 'it has no versions (tags such as v0.1.0)' : `it has ${all.map((r) => r.version).join(', ')}`

// A revision to look at: a tag (whose version it must hold) or a commit of a branch.
interface Candidate {
  rev: string
  label: string // what the tables print: the version, or the branch and commit
  version: string | null // the tag's version
}

// The branch git calls origin/HEAD, the repository's default.
async function defaultBranch(dir: string): Promise<string> {
  const ref = await git(['rev-parse', '--abbrev-ref', 'origin/HEAD'], dir).catch(() => 'origin/HEAD')
  return ref.replace(/^origin\//, '')
}

async function branchHead(dir: string, branch: string): Promise<Candidate> {
  const sha = await git(['rev-parse', '--short', `origin/${branch}`], dir)
  return { rev: `origin/${branch}`, label: `${branch} ${sha}`, version: null }
}

const fromRelease = (r: Release): Candidate => ({ rev: `refs/tags/${r.tag}`, label: r.version, version: r.version })

const stable = (all: Release[]) => all.filter((r) => semver.prerelease(r.version) === null)

// What a source may install, newest first.
async function candidatesFor(dir: string, source: Source): Promise<Candidate[]> {
  const all = await releases(dir)
  const { want } = source
  switch (want.kind) {
    case 'latest': {
      const usable = stable(all)
      return usable.length > 0 ? usable.map(fromRelease) : [await branchHead(dir, await defaultBranch(dir))]
    }
    case 'range': {
      const usable = all.filter((r) => semver.satisfies(r.version, want.range))
      if (usable.length === 0) throw new CliError(`no version of ${source.url} is in ${want.range}: ${listed(all)}`)
      return usable.map(fromRelease)
    }
    case 'exact': {
      const release = all.find((r) => r.version === want.version)
      if (release === undefined) {
        throw new CliError(`${source.url} has no version ${want.version} (a tag v${want.version}): ${listed(all)}`)
      }
      return [fromRelease(release)]
    }
    case 'ref': {
      if (await gitOk(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${want.ref}`], dir)) {
        return [await branchHead(dir, want.ref)]
      }
      if (!(await gitOk(['rev-parse', '--verify', '--quiet', `${want.ref}^{commit}`], dir))) {
        throw new CliError(`${source.url} has no branch, tag or commit "${want.ref}"`)
      }
      return [{ rev: want.ref, label: want.ref, version: null }]
    }
  }
}

// ---- What a version of a module needs, and who needs it

interface Module {
  name: string
  version: string
  core: string // the core versions it takes
  ranges: Record<string, string> // the modules it needs, and the versions of each it takes
}

// The package.json of a revision, read without checking it out; a string says why it is no module.
async function manifestAt(dir: string, rev: string): Promise<Module | string> {
  let pkg: unknown
  try {
    pkg = JSON.parse(await git(['show', `${rev}:package.json`], dir))
  } catch {
    return 'it has no package.json that parses'
  }
  if (!isObject(pkg) || !isObject(pkg.argus)) return 'its package.json has no "argus" field: it is no Argus module'
  const { argus } = pkg
  if (typeof argus.name !== 'string' || typeof pkg.version !== 'string' || typeof argus.core !== 'string') {
    return 'its package.json lacks version, argus.name or argus.core'
  }
  const needs = isObject(argus.needs) && isObject(argus.needs.modules) ? argus.needs.modules : {}
  const ranges = Object.fromEntries(
    Object.entries(needs).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
  return { name: argus.name, version: pkg.version, core: argus.core, ranges }
}

const fits = (version: string, range: string) => semver.satisfies(version, range, { includePrerelease: true })

// Why `m` cannot be there with `others`: this core, the modules it needs, the modules that need it. Empty when it can.
function problemsOf(m: Module, others: ReadonlyMap<string, Module>): string[] {
  const problems: string[] = []
  if (!fits(CORE_VERSION, m.core))
    problems.push(`${m.name} ${m.version} needs argus ${m.core}, this argus is ${CORE_VERSION}`)
  for (const [need, range] of Object.entries(m.ranges)) {
    const dep = others.get(need)
    if (dep === undefined) problems.push(`${m.name} ${m.version} needs ${need} ${range}, which is not installed`)
    else if (!fits(dep.version, range)) {
      problems.push(`${m.name} ${m.version} needs ${need} ${range}, and ${need} is ${dep.version}`)
    }
  }
  for (const other of others.values()) {
    const range = other.ranges[m.name]
    if (other.name !== m.name && range !== undefined && !fits(m.version, range)) {
      problems.push(`${other.name} needs ${m.name} ${range}: ${m.version} would break it`)
    }
  }
  return problems
}

// Every valid module in the modules folder, by name.
async function modulesThere(config: Config): Promise<Map<string, Module>> {
  const found = await findModules(config.modulesDir, () => undefined)
  return new Map(
    found
      .filter((f) => f.claimed && f.error === null)
      .map((f) => [f.name, { name: f.name, version: f.version, core: f.core, ranges: { ...f.moduleRanges } }]),
  )
}

const without = (all: ReadonlyMap<string, Module>, name: string): Map<string, Module> =>
  new Map([...all].filter(([key]) => key !== name))

// ---- The config's record of where modules came from

const sourceOf = (config: Config, name: string): string | undefined =>
  Object.hasOwn(config.modules, name) ? config.modules[name]?.source : undefined

const folderOf = (config: Config, name: string) => path.join(config.modulesDir, name)

const isClone = (dir: string) => fs.existsSync(path.join(dir, '.git'))

// The config with one module's entry changed by `change`; undefined removes the entry. Keys keep their order, and
// Object.fromEntries makes plain own properties, so no name reaches a prototype.
function withEntry(raw: Obj, name: string, change: (entry: Obj) => Obj | undefined): Obj {
  const modules = isObject(raw.modules) ? Object.entries(raw.modules) : []
  const current = modules.find(([key]) => key === name)?.[1]
  const entry = change(isObject(current) ? current : {})
  const entries: [string, unknown][] = current === undefined ? [...modules, [name, entry]] : modules
  const updated = entries
    .map(([key, value]): [string, unknown] => [key, key === name ? entry : value])
    .filter(([key, value]) => key !== name || value !== undefined)
  return { ...raw, modules: Object.fromEntries(updated) }
}

// ---- Checking out, with the module's packages

async function hasPackages(dir: string): Promise<boolean> {
  try {
    const pkg: unknown = JSON.parse(await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8'))
    return isObject(pkg) && isObject(pkg.dependencies) && Object.keys(pkg.dependencies).length > 0
  } catch {
    return false
  }
}

// The packages the module lists, in its own node_modules; nothing when it lists none.
async function preparePackages(dir: string): Promise<void> {
  if (await hasPackages(dir)) await installPackages(dir, fs.existsSync(path.join(dir, 'package-lock.json')))
}

async function checkout(dir: string, rev: string): Promise<void> {
  await git(['checkout', '--quiet', '--detach', rev], dir)
}

async function hasLocalChanges(dir: string): Promise<boolean> {
  return (await git(['status', '--porcelain', '--untracked-files=no'], dir)) !== ''
}

// The module checked against the contract, as argus check does. A module that breaks it is refused; when the modules
// cannot be started at all (a store the config enables is down), the check is skipped with a warning.
async function contractErrors(config: Config, name: string): Promise<{ errors: string[]; skipped: string | null }> {
  try {
    const { verdicts } = await checkModules(config, name)
    return { errors: verdicts.flatMap((v) => v.errors), skipped: null }
  } catch (err) {
    if (err instanceof CliError) return { errors: [], skipped: err.message }
    throw err
  }
}

// ---- argus install

interface Installed {
  name: string
  version: string
  label: string
  replaced: string | null // the version there before, when the module was installed already
  passed: { label: string; problems: string[] }[] // newer versions not taken, and why
  checkSkipped: string | null
}

// For a module a source cannot have because another is not installed: where that one may be.
function hint(source: Source, problems: string[]): string {
  const missing = problems.flatMap((p) => /needs (\S+) .+?, which is not installed$/.exec(p)?.[1] ?? [])
  if (missing.length === 0 || source.owner === null) return ''
  return `; install ${missing.length === 1 ? 'it' : 'them'} first: ${missing.map((m) => `argus install ${source.owner ?? ''}/argus-${m}`).join(', ')}`
}

async function install(config: Config, source: Source): Promise<Installed> {
  fs.mkdirSync(config.modulesDir, { recursive: true })
  // A dot folder: findModules does not see it, so a server starting meanwhile does not take it for a module.
  const temp = path.join(config.modulesDir, `.install-${crypto.randomBytes(4).toString('hex')}`)
  try {
    await git(['clone', '--quiet', '--no-checkout', source.url, temp])
    const candidates = await candidatesFor(temp, source)
    const there = await modulesThere(config)
    const passed: Installed['passed'] = []
    let chosen: { candidate: Candidate; module: Module } | null = null
    for (const candidate of candidates) {
      // oxlint-disable-next-line no-await-in-loop -- newest first, stopping at the first version that fits
      const module = await manifestAt(temp, candidate.rev)
      if (typeof module === 'string') {
        passed.push({ label: candidate.label, problems: [module] })
        continue
      }
      if (candidate.version !== null && module.version !== candidate.version) {
        passed.push({ label: candidate.label, problems: [`its tag holds version ${module.version}`] })
        continue
      }
      const dir = folderOf(config, module.name)
      if (there.has(module.name) && !(sourceOf(config, module.name) !== undefined && isClone(dir))) {
        throw new CliError(
          `a module named "${module.name}" is in ${dir} already, and argus install did not put it there: remove it by hand first`,
        )
      }
      const problems = problemsOf(module, without(there, module.name))
      if (problems.length === 0) {
        chosen = { candidate, module }
        break
      }
      passed.push({ label: candidate.label, problems })
    }
    if (chosen === null) {
      const [newest] = passed
      const why = newest === undefined ? 'it has no versions' : `${newest.label}: ${newest.problems.join('; ')}`
      throw new CliError(`cannot install ${source.text}: ${why}${hint(source, newest?.problems ?? [])}`)
    }

    const { candidate, module } = chosen
    await checkout(temp, candidate.rev)
    const found = await readModuleAt(temp)
    const invalid = found === null ? 'no "argus" field' : found.error
    if (invalid !== null) throw new CliError(`${source.url} ${candidate.label} is no valid module: ${invalid}`)
    await preparePackages(temp)

    const target = folderOf(config, module.name)
    const replaced = there.get(module.name)?.version ?? null
    const old = path.join(config.modulesDir, `.old-${path.basename(temp)}`)
    if (fs.existsSync(target)) fs.renameSync(target, old)
    fs.renameSync(temp, target)
    const restore = () => {
      fs.rmSync(target, { recursive: true, force: true })
      if (fs.existsSync(old)) fs.renameSync(old, target)
    }
    let check: Awaited<ReturnType<typeof contractErrors>>
    try {
      check = await contractErrors(config, module.name)
    } catch (err) {
      restore()
      throw err
    }
    if (check.errors.length > 0) {
      restore()
      throw new CliError(
        `${module.name} ${module.version} breaks the module contract, so it was not installed: ${check.errors.join('; ')}`,
      )
    }
    fs.rmSync(old, { recursive: true, force: true })
    return {
      name: module.name,
      version: module.version,
      label: candidate.label,
      replaced,
      passed,
      checkSkipped: check.skipped,
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function printInstalled(done: Installed, source: Source, config: Config): void {
  const what = done.label === done.version ? done.version : `${done.version} (${done.label})`
  const verb =
    done.replaced === null
      ? 'installed'
      : done.replaced === done.version
        ? 'reinstalled'
        : `replaced ${done.name} ${done.replaced} with`
  const into = tilde(folderOf(config, done.name))
  print(`${paint('green', '✓')} ${verb} ${paint('bold', done.name)} ${what} from ${source.url} into ${into}`)
  for (const p of done.passed) print(`  ${paint('yellow', `! ${p.label} not taken: ${p.problems.join('; ')}`)}`)
  print(
    done.checkSkipped === null
      ? `${paint('green', '✓')} it keeps the module contract (argus check ${done.name})`
      : paint('yellow', `⚠ not checked against the module contract: ${done.checkSkipped}`),
  )
}

export async function installCommand(
  spec: string | undefined,
  opts: { configPath: string | undefined },
): Promise<void> {
  const { config, file } = readConfig({ path: opts.configPath })
  if (spec === undefined) {
    await installFromConfig(config, file, opts.configPath)
    return
  }
  const source = parseSource(spec)
  const done = await install(config, source)
  const written = editConfig(opts.configPath, file, (raw) =>
    withEntry(raw, done.name, (entry) => ({ ...entry, source: source.text })),
  )
  printInstalled(done, source, config)
  print(paint('dim', `recorded in ${tilde(written.file)}: "${done.name}": { "source": "${source.text}" }`))
  print()
  await applyToServer(written.config, opts.configPath)
}

// Every module the config has a source for and the modules folder lacks: a new machine, or a folder cleared. One that
// needs another still missing waits for it; what cannot be installed is listed, and makes the exit code 1.
async function installFromConfig(config: Config, file: string | null, configPath: string | undefined): Promise<void> {
  let missing = Object.keys(config.modules)
    .filter((name) => sourceOf(config, name) !== undefined && !fs.existsSync(folderOf(config, name)))
    .toSorted()
  if (missing.length === 0) {
    print(
      paint(
        'dim',
        `○ every module the config names a source for is installed (${file === null ? 'no config file' : tilde(file)})`,
      ),
    )
    return
  }
  const failures = new Map<string, string>()
  let progress = true
  while (progress && missing.length > 0) {
    progress = false
    const waiting: string[] = []
    for (const name of missing) {
      const source = parseSource(sourceOf(config, name) ?? '')
      try {
        // oxlint-disable-next-line no-await-in-loop -- one at a time: each sees the modules installed before it
        printInstalled(await install(config, source), source, config)
        failures.delete(name)
        progress = true
      } catch (err) {
        if (!(err instanceof CliError)) throw err
        failures.set(name, err.message)
        waiting.push(name)
      }
    }
    missing = waiting
  }
  for (const [name, reason] of failures) print(paint('red', `✗ ${name}: ${reason}`))
  print()
  await applyToServer(readConfig({ path: configPath }).config, configPath)
  if (failures.size > 0) process.exitCode = 1
}

// ---- argus update

interface Plan {
  name: string
  source: Source
  dir: string
  now: string // the version there
  latest: string // the newest there is: a release, or the branch's head
  candidates: { candidate: Candidate; module: Module }[] // newer than `now`, allowed by the source, newest first
  chosen: { candidate: Candidate; module: Module } | null
  outside: string | null // a release newer than the source allows
  result: 'update' | 'current' | 'pinned' | 'changed' | 'missing'
}

// What a module installed with argus install may be updated to: the releases newer than it that its source allows, or
// the new head of the branch it follows. Fetches from its repository.
async function planFor(config: Config, name: string, sourceText: string, now: string): Promise<Plan> {
  const source = parseSource(sourceText)
  const dir = folderOf(config, name)
  const plan: Plan = {
    name,
    source,
    dir,
    now,
    latest: now,
    candidates: [],
    chosen: null,
    outside: null,
    result: 'current',
  }
  if (!isClone(dir)) return { ...plan, result: 'missing' }
  if (source.want.kind === 'exact') return { ...plan, result: 'pinned' }
  if (await hasLocalChanges(dir)) return { ...plan, result: 'changed' }
  await git(['fetch', '--quiet', '--tags', '--force', '--prune', 'origin'], dir)
  const all = await releases(dir)
  const { want } = source
  let candidates: Candidate[]
  if (want.kind === 'ref' || (want.kind === 'latest' && stable(all).length === 0)) {
    const branch = want.kind === 'ref' ? want.ref : await defaultBranch(dir)
    if (!(await gitOk(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], dir))) {
      return { ...plan, result: 'pinned' } // a tag or a commit: it does not move
    }
    const head = await branchHead(dir, branch)
    const at = await git(['rev-parse', 'HEAD'], dir)
    const target = await git(['rev-parse', head.rev], dir)
    plan.latest = head.label
    candidates = at === target ? [] : [head]
  } else {
    const allowed = want.kind === 'range' ? all.filter((r) => semver.satisfies(r.version, want.range)) : stable(all)
    const [newest] = stable(all)
    const [newestAllowed] = allowed
    plan.latest = newest?.version ?? now
    if (newest !== undefined && semver.gt(newest.version, newestAllowed?.version ?? now)) {
      plan.outside = `${newest.version} is outside ${source.text}`
    }
    candidates = allowed.filter((r) => semver.valid(now) === null || semver.gt(r.version, now)).map(fromRelease)
  }
  for (const candidate of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- a few tags, read one after another
    const module = await manifestAt(dir, candidate.rev)
    if (typeof module === 'string' || module.name !== name) continue
    if (candidate.version !== null && module.version !== candidate.version) continue
    plan.candidates.push({ candidate, module })
  }
  return plan
}

type Choice = Plan['candidates'][number]

// The candidates of a plan that would move it forward from where `state` has it, newest first.
function forward(plan: Plan, state: ReadonlyMap<string, Module>, moved: ReadonlyMap<string, Choice>): Choice[] {
  const current = state.get(plan.name)?.version ?? plan.now
  return plan.candidates.filter(({ candidate, module }) =>
    candidate.version === null
      ? !moved.has(plan.name) && plan.chosen === null
      : semver.valid(current) === null || semver.gt(module.version, current),
  )
}

// Problems of `m` itself (this core, a module it needs), not of the modules that need it: those are theirs.
const ownProblems = (m: Module, state: ReadonlyMap<string, Module>): string[] =>
  problemsOf(m, without(state, m.name)).filter((p) => p.startsWith(`${m.name} `))

// The first need `state` does not meet, of a module that had all of its own met before; 'core' for a module this
// core cannot run; null when every one is met.
function firstUnmet(
  state: ReadonlyMap<string, Module>,
  before: ReadonlySet<string>,
): { needer: string; need: string; range: string } | 'core' | null {
  for (const m of state.values()) {
    if (before.has(m.name)) continue
    if (!fits(CORE_VERSION, m.core)) return 'core'
    for (const [need, range] of Object.entries(m.ranges)) {
      const dep = state.get(need)
      if (dep === undefined || !fits(dep.version, range)) return { needer: m.name, need, range }
    }
  }
  return null
}

// `plan` moved to `choice`, with the modules this breaks moved along, each to its newest candidate that mends it: of
// a module and one it needs, the one not moved yet moves. So two modules that only work in their new versions together
// move together. Null when it cannot be done without breaking a module (one broken before does not count).
function tryMove(
  plans: Plan[],
  there: ReadonlyMap<string, Module>,
  plan: Plan,
  choice: Choice,
): Map<string, Choice> | null {
  const before = new Set([...there.values()].filter((m) => ownProblems(m, there).length > 0).map((m) => m.name))
  const state = new Map(there).set(plan.name, choice.module)
  const moved = new Map<string, Choice>([[plan.name, choice]])
  // Each step moves one more module, so there are at most as many steps as plans.
  for (let step = 0; step <= plans.length; step += 1) {
    const unmet = firstUnmet(state, before)
    if (unmet === null) return moved
    if (unmet === 'core' || !state.has(unmet.need)) return null
    const { needer, need } = unmet
    const mover = !moved.has(needer) ? needer : !moved.has(need) ? need : null
    const other = plans.find((p) => p.name === mover)
    if (mover === null || other === undefined) return null
    const fix = forward(other, state, moved).find((c) => {
      const tried = new Map(state).set(mover, c.module)
      const range = tried.get(needer)?.ranges[need]
      const dep = tried.get(need)
      return fits(CORE_VERSION, c.module.core) && dep !== undefined && (range === undefined || fits(dep.version, range))
    })
    if (fix === undefined) return null
    state.set(mover, fix.module)
    moved.set(mover, fix)
  }
  return null
}

// Moves each module to the newest candidate that breaks nothing, with the modules it must move along, until nothing
// moves: a module held back by another may move once that one has.
function settle(plans: Plan[], there: Map<string, Module>): void {
  let progress = true
  while (progress) {
    progress = false
    for (const plan of plans) {
      for (const choice of forward(plan, there, new Map())) {
        const moved = tryMove(plans, there, plan, choice)
        if (moved === null) continue
        for (const [name, c] of moved) {
          const target = plans.find((p) => p.name === name)
          if (target === undefined) continue
          target.chosen = c
          target.result = 'update'
          there.set(name, c.module)
        }
        progress = true
        break
      }
    }
  }
}

// Why the newest candidate was not taken, given where every module ends up.
function heldBack(plan: Plan, there: ReadonlyMap<string, Module>): string[] {
  const reasons: string[] = []
  const [newest] = plan.candidates
  if (newest !== undefined && newest !== plan.chosen)
    reasons.push(...problemsOf(newest.module, without(there, plan.name)))
  if (plan.outside !== null) reasons.push(plan.outside)
  return reasons
}

export async function updateCommand(
  name: string | undefined,
  opts: { configPath: string | undefined; dryRun: boolean },
): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  const managed = Object.keys(config.modules)
    .filter((n) => sourceOf(config, n) !== undefined)
    .toSorted()
  if (name !== undefined && !managed.includes(name)) {
    throw new CliError(`${name} was not installed with argus install, so argus update does not manage it`)
  }
  if (managed.length === 0) {
    print(paint('dim', '○ no module was installed with argus install: there is nothing to update'))
    return
  }
  const there = await modulesThere(config)
  const plans: Plan[] = []
  // With a module named, only it moves; the others stay where they are and only constrain it.
  for (const n of name === undefined ? managed : [name]) {
    // oxlint-disable-next-line no-await-in-loop -- one repository after another
    plans.push(await planFor(config, n, sourceOf(config, n) ?? '', there.get(n)?.version ?? '?'))
  }
  settle(plans, there)

  const rows: Cell[][] = []
  const notes: string[][] = []
  for (const plan of plans) {
    const reasons = plan.result === 'update' || plan.result === 'current' ? heldBack(plan, there) : []
    const to = plan.chosen?.candidate.label ?? plan.now
    const [icon, format, text]: [string, Cell['format'], string] =
      plan.result === 'update'
        ? ['●', 'green', `${opts.dryRun ? 'would update' : 'updated'} to ${to}`]
        : plan.result === 'pinned'
          ? ['○', 'gray', `pinned at ${plan.now}`]
          : plan.result === 'changed'
            ? ['!', 'yellow', 'has local changes: not updated']
            : plan.result === 'missing'
              ? ['✗', 'red', 'not in the modules folder: argus install']
              : reasons.length > 0
                ? ['!', 'yellow', `stays at ${plan.now}`]
                : ['○', 'gray', 'up to date']
    rows.push([
      { text: icon, format },
      { text: plan.name, format: 'bold' },
      { text: plan.now },
      { text: plan.latest },
      { text, format },
    ])
    notes.push(reasons)
  }

  const changes = plans.filter((p) => p.chosen !== null)
  if (!opts.dryRun) await apply(config, changes)

  const [header = '', ...lines] = table(['', 'MODULE', 'NOW', 'LATEST', 'RESULT'], rows)
  print(header)
  for (const [i, line] of lines.entries()) {
    print(line)
    for (const reason of notes[i] ?? []) print(`   ${paint('yellow', `└ ${reason}`)}`)
  }
  print()
  if (changes.length === 0 || opts.dryRun) {
    if (opts.dryRun && changes.length > 0) print(paint('dim', 'nothing was changed: run argus update to do it'))
    return
  }
  await applyToServer(config, opts.configPath)
}

// Checks out each update, with its packages, then checks the updated modules against the contract; if one breaks it,
// every one goes back to where it was.
async function apply(config: Config, changes: Plan[]): Promise<void> {
  const before = new Map<string, string>()
  const undo = async () => {
    for (const [dir, rev] of before) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another, back as they were
      await checkout(dir, rev)
      // oxlint-disable-next-line no-await-in-loop -- its packages with it
      await preparePackages(dir)
    }
  }
  try {
    for (const plan of changes) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another
      before.set(plan.dir, await git(['rev-parse', 'HEAD'], plan.dir))
      // oxlint-disable-next-line no-await-in-loop -- checked out before its packages are read
      await checkout(plan.dir, plan.chosen?.candidate.rev ?? 'HEAD')
      // oxlint-disable-next-line no-await-in-loop -- its packages with it
      await preparePackages(plan.dir)
    }
    for (const plan of changes) {
      // oxlint-disable-next-line no-await-in-loop -- each check starts the modules anew
      const { errors } = await contractErrors(config, plan.name)
      if (errors.length > 0) {
        throw new CliError(
          `${plan.name} ${plan.chosen?.module.version ?? ''} breaks the module contract (${errors.join('; ')}): nothing was updated`,
        )
      }
    }
  } catch (err) {
    await undo()
    throw err
  }
}

// ---- argus remove

export async function removeCommand(name: string, opts: { configPath: string | undefined }): Promise<void> {
  const { config, file } = readConfig({ path: opts.configPath })
  const dir = folderOf(config, name)
  if (sourceOf(config, name) === undefined || !isClone(dir)) {
    throw new CliError(
      `${name} was not installed with argus install, and argus remove takes only those: to stop it, argus disable ${name}`,
    )
  }
  const dependents = [...(await modulesThere(config)).values()].filter(
    (m) => m.name !== name && m.ranges[name] !== undefined,
  )
  if (dependents.length > 0) {
    const names = dependents.map((m) => m.name).join(', ')
    throw new CliError(
      `${names} ${dependents.length === 1 ? 'needs' : 'need'} ${name}: remove ${dependents.length === 1 ? 'it' : 'them'} first`,
    )
  }
  if (await hasLocalChanges(dir)) {
    throw new CliError(`${dir} has changes of its own: commit or discard them first, or delete the folder by hand`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
  const written = editConfig(opts.configPath, file, (raw) => withEntry(raw, name, () => undefined))
  print(`${paint('green', '✓')} removed ${paint('bold', name)} (${tilde(dir)}) and its entry in ${tilde(written.file)}`)
  print()
  await applyToServer(written.config, opts.configPath)
}
