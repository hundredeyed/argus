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
import type { UpdateReportAnswer } from '../../src/schemas.ts'
import { checkModules, checkModulesAfresh } from './check.ts'
import { editConfig, isObject } from './configfile.ts'
import type { Obj } from './configfile.ts'
import { applyToServer } from './drift.ts'
import { git, gitOk, installCorePackages, installPackages } from './git.ts'
import { CliError, paint, print, printJson, table, tilde } from './output.ts'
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

// Why `m` cannot be there with `others`: the core, the modules it needs, the modules that need it. Empty when it can.
// `core` is the core's version: this one's, or the one an update would move it to.
function problemsOf(m: Module, others: ReadonlyMap<string, Module>, core = CORE_VERSION): string[] {
  const problems: string[] = []
  if (!fits(core, m.core)) {
    const whose = core === CORE_VERSION ? `this argus is ${core}` : `argus would be ${core}`
    problems.push(`${m.name} ${m.version} needs argus ${m.core}, ${whose}`)
  }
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

// ---- What a module may be updated to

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
const ownProblems = (m: Module, state: ReadonlyMap<string, Module>, core: string): string[] =>
  problemsOf(m, without(state, m.name), core).filter((p) => p.startsWith(`${m.name} `))

// The first need `state` does not meet, of a module that had all of its own met before; 'core' for a module this
// core cannot run; null when every one is met.
function firstUnmet(
  state: ReadonlyMap<string, Module>,
  before: ReadonlySet<string>,
  core: string,
): { needer: string; need: string; range: string } | 'core' | null {
  for (const m of state.values()) {
    if (before.has(m.name)) continue
    if (!fits(core, m.core)) return 'core'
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
  core: string,
): Map<string, Choice> | null {
  const before = new Set([...there.values()].filter((m) => ownProblems(m, there, core).length > 0).map((m) => m.name))
  const state = new Map(there).set(plan.name, choice.module)
  const moved = new Map<string, Choice>([[plan.name, choice]])
  // Each step moves one more module, so there are at most as many steps as plans.
  for (let step = 0; step <= plans.length; step += 1) {
    const unmet = firstUnmet(state, before, core)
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
      return fits(core, c.module.core) && dep !== undefined && (range === undefined || fits(dep.version, range))
    })
    if (fix === undefined) return null
    state.set(mover, fix.module)
    moved.set(mover, fix)
  }
  return null
}

// Moves each module to the newest candidate that breaks nothing, with the modules it must move along, until nothing
// moves: a module held back by another may move once that one has.
function settle(plans: Plan[], there: Map<string, Module>, core: string): void {
  let progress = true
  while (progress) {
    progress = false
    for (const plan of plans) {
      for (const choice of forward(plan, there, new Map())) {
        const moved = tryMove(plans, there, plan, choice, core)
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
function heldBack(plan: Plan, there: ReadonlyMap<string, Module>, core: string): string[] {
  const reasons: string[] = []
  const [newest] = plan.candidates
  if (newest !== undefined && newest !== plan.chosen)
    reasons.push(...problemsOf(newest.module, without(there, plan.name), core))
  if (plan.outside !== null) reasons.push(plan.outside)
  return reasons
}

// ---- The core's own checkout

// npm's own file: `npm install` rewrites it, and left changed it would refuse the move.
const LOCK = 'package-lock.json'

// The checkout argus update moves: the one this argus runs from. ARGUS_CORE_DIR names another; empty, none (the tests
// set it so, which leaves the checkout they run from alone).
const coreDir = (): string => process.env.ARGUS_CORE_DIR ?? path.resolve(import.meta.dirname, '..', '..')

interface CorePlan {
  dir: string
  now: string // the version there
  commit: string // and its commit: a commit may change argus and leave the version
  latest: string // the same two at the head of the branch it follows
  latestCommit: string
  target: string | null // the commit to move to, when the branch is ahead of this checkout
  result: 'update' | 'current' | 'pinned' | 'changed' | 'held'
  notes: string[]
}

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line !== '')

async function coreVersionAt(dir: string, rev: string): Promise<string> {
  try {
    const pkg: unknown = JSON.parse(await git(['show', `${rev}:package.json`], dir))
    return isObject(pkg) && typeof pkg.version === 'string' ? pkg.version : '?'
  } catch {
    return '?'
  }
}

// What the core may be updated to: the head of the branch its checkout follows, when that is ahead of it. Fetches
// from its repository. Null when the core is no git checkout: then it is not argus update's to move.
async function planCore(dir: string): Promise<CorePlan | null> {
  if (dir === '' || !isClone(dir)) return null
  const head = await git(['rev-parse', 'HEAD'], dir)
  const now = await coreVersionAt(dir, head)
  const commit = await git(['rev-parse', '--short', head], dir)
  const plan: CorePlan = {
    dir,
    now,
    commit,
    latest: now,
    latestCommit: commit,
    target: null,
    result: 'current',
    notes: [],
  }
  // A commit or a tag checked out, or a branch that follows none of a repository: it does not move.
  if (!(await gitOk(['rev-parse', '--verify', '--quiet', '@{upstream}'], dir))) return { ...plan, result: 'pinned' }
  await git(['fetch', '--quiet'], dir)
  const target = await git(['rev-parse', '@{upstream}'], dir)
  // Level with its branch, or ahead of it (where argus is developed): nothing to take.
  if (target === head || (await gitOk(['merge-base', '--is-ancestor', target, head], dir))) return plan
  plan.latest = await coreVersionAt(dir, target)
  plan.latestCommit = await git(['rev-parse', '--short', target], dir)
  if (!(await gitOk(['merge-base', '--is-ancestor', head, target], dir))) {
    return { ...plan, result: 'changed', notes: ['it has commits its branch does not have'] }
  }
  // Changes of its own in the files the update brings: git would refuse to write over them.
  const local = linesOf(await git(['diff', '--name-only', 'HEAD'], dir)).filter((file) => file !== LOCK)
  const incoming = new Set(linesOf(await git(['diff', '--name-only', head, target], dir)))
  const clash = local.filter((file) => incoming.has(file))
  if (clash.length > 0) {
    return { ...plan, result: 'changed', notes: [`it has changes of its own in ${clash.join(', ')}`] }
  }
  return { ...plan, target }
}

// The checkout moved to a commit, forward or back, with its packages when their lists changed.
async function moveCore(dir: string, to: string): Promise<void> {
  const from = await git(['rev-parse', 'HEAD'], dir)
  if (from === to) return
  if ((await git(['status', '--porcelain', '--untracked-files=no', '--', LOCK], dir)) !== '') {
    await git(['checkout', '--', LOCK], dir)
  }
  const ahead = await gitOk(['merge-base', '--is-ancestor', from, to], dir)
  await git(ahead ? ['merge', '--ff-only', '--quiet', to] : ['reset', '--keep', '--quiet', to], dir)
  const changed = linesOf(await git(['diff', '--name-only', from, to], dir))
  if (changed.some((file) => /(^|\/)package(-lock)?\.json$/.test(file))) await installCorePackages(dir)
}

const isEnabled = (config: Config, name: string): boolean =>
  !(Object.hasOwn(config.modules, name) && config.modules[name]?.enabled === false)

// Settles the modules, and decides whether the core moves with them. It moves only when every module that works with
// this core works with the new one too, as it is or in a version it moves to; a module the config disables holds
// nothing back. Returns the core version the modules were settled for.
function settleAll(config: Config, plans: Plan[], there: Map<string, Module>, core: CorePlan | null): string {
  if (core !== null && core.target !== null) {
    const trial = plans.map((plan) => ({ ...plan }))
    const state = new Map(there)
    settle(trial, state, core.latest)
    const broken = [...state.values()]
      .filter((m) => {
        const was = there.get(m.name)
        return isEnabled(config, m.name) && was !== undefined && ownProblems(was, there, CORE_VERSION).length === 0
      })
      .flatMap((m) => ownProblems(m, state, core.latest))
    if (broken.length === 0) {
      for (const [i, plan] of plans.entries()) Object.assign(plan, trial[i])
      for (const [name, module] of state) there.set(name, module)
      core.result = 'update'
      return core.latest
    }
    core.result = 'held'
    core.notes.push(...broken)
  }
  settle(plans, there, CORE_VERSION)
  return CORE_VERSION
}

// ---- argus update

type Outcome = UpdateReportAnswer['modules'][number]['result']

// What a row of the table says of an outcome.
function said(result: Outcome, now: string, to: string, dryRun: boolean): [string, Cell['format'], string] {
  switch (result) {
    case 'update':
      return ['●', 'green', `${dryRun ? 'would update' : 'updated'} to ${to}`]
    case 'pinned':
      return ['○', 'gray', `pinned at ${now}`]
    case 'changed':
      return ['!', 'yellow', 'has local changes: not updated']
    case 'missing':
      return ['✗', 'red', 'not in the modules folder: argus install']
    case 'held':
      return ['!', 'yellow', `stays at ${now}`]
    case 'current':
      return ['○', 'gray', 'up to date']
  }
}

export async function updateCommand(
  name: string | undefined,
  opts: { configPath: string | undefined; dryRun: boolean; json: boolean },
): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  const managed = Object.keys(config.modules)
    .filter((n) => sourceOf(config, n) !== undefined)
    .toSorted()
  if (name !== undefined && !managed.includes(name)) {
    throw new CliError(`${name} was not installed with argus install, so argus update does not manage it`)
  }
  // With a module named, only it moves; the core and the other modules stay where they are and only constrain it.
  const core = name === undefined ? await planCore(coreDir()) : null
  if (managed.length === 0 && core === null) {
    if (opts.json)
      printJson({ dryRun: opts.dryRun, changed: false, core: null, modules: [] } satisfies UpdateReportAnswer)
    else print(paint('dim', '○ no module was installed with argus install: there is nothing to update'))
    return
  }
  const there = await modulesThere(config)
  // Each fetches from a repository of its own, so all at once.
  const plans = await Promise.all(
    (name === undefined ? managed : [name]).map((n) =>
      planFor(config, n, sourceOf(config, n) ?? '', there.get(n)?.version ?? '?'),
    ),
  )
  const settledFor = settleAll(config, plans, there, core)

  const report: UpdateReportAnswer = { dryRun: opts.dryRun, changed: false, core: null, modules: [] }
  const rows: Cell[][] = []
  const notes: string[][] = []
  if (core !== null) {
    const { now, commit, latest, latestCommit, result, notes: why } = core
    report.core = { now, commit, latest, latestCommit, result, notes: why }
    const [icon, format, text] = said(result, `${now} ${commit}`, `${latest} ${latestCommit}`, opts.dryRun)
    rows.push([
      { text: icon, format },
      { text: '(argus)', format: 'bold' },
      { text: `${now} ${commit}` },
      { text: `${latest} ${latestCommit}` },
      { text: result === 'pinned' ? 'follows no branch: not updated' : text, format },
    ])
    notes.push(why)
  }
  for (const plan of plans) {
    const reasons = plan.result === 'update' || plan.result === 'current' ? heldBack(plan, there, settledFor) : []
    const to = plan.chosen?.candidate.label ?? null
    const result: Outcome = plan.result === 'current' && reasons.length > 0 ? 'held' : plan.result
    report.modules.push({ name: plan.name, now: plan.now, latest: plan.latest, to, result, notes: reasons })
    const [icon, format, text] = said(result, plan.now, to ?? plan.now, opts.dryRun)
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
  const moving = core?.result === 'update' ? core : null
  report.changed = changes.length > 0 || moving !== null
  if (!opts.dryRun) await apply(config, changes, moving, opts.configPath)

  // As JSON the command only reports: whoever asked applies the change to the server.
  if (opts.json) {
    printJson(report)
    return
  }
  const [header = '', ...lines] = table(['', 'MODULE', 'NOW', 'LATEST', 'RESULT'], rows)
  print(header)
  for (const [i, line] of lines.entries()) {
    print(line)
    for (const reason of notes[i] ?? []) print(`   ${paint('yellow', `└ ${reason}`)}`)
  }
  print()
  if (!report.changed || opts.dryRun) {
    if (opts.dryRun && report.changed) print(paint('dim', 'nothing was changed: run argus update to do it'))
    return
  }
  await applyToServer(config, opts.configPath)
}

// The modules that keep the contract now, started in this process; null when they cannot be started at all.
async function working(config: Config): Promise<Set<string> | null> {
  try {
    const { verdicts } = await checkModules(config, undefined)
    return new Set(verdicts.filter((v) => v.errors.length === 0).map((v) => v.name))
  } catch (err) {
    if (err instanceof CliError) return null
    throw err
  }
}

// Moves the core, then checks out each update with its packages, then checks against the contract: the updated
// modules, or with a new core every module that kept it before, started by the new core's own code. If one breaks it,
// everything goes back to where it was.
async function apply(
  config: Config,
  changes: Plan[],
  core: CorePlan | null,
  configPath: string | undefined,
): Promise<void> {
  const worked = core === null ? null : await working(config)
  const before = new Map<string, string>()
  let coreWas: string | null = null
  const undo = async () => {
    for (const [dir, rev] of before) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another, back as they were
      await checkout(dir, rev)
      // oxlint-disable-next-line no-await-in-loop -- its packages with it
      await preparePackages(dir)
    }
    if (core !== null && coreWas !== null) await moveCore(core.dir, coreWas)
  }
  try {
    if (core !== null && core.target !== null) {
      coreWas = await git(['rev-parse', 'HEAD'], core.dir)
      await moveCore(core.dir, core.target)
    }
    for (const plan of changes) {
      // oxlint-disable-next-line no-await-in-loop -- one module after another
      before.set(plan.dir, await git(['rev-parse', 'HEAD'], plan.dir))
      // oxlint-disable-next-line no-await-in-loop -- checked out before its packages are read
      await checkout(plan.dir, plan.chosen?.candidate.rev ?? 'HEAD')
      // oxlint-disable-next-line no-await-in-loop -- its packages with it
      await preparePackages(plan.dir)
    }
    if (core === null) {
      for (const plan of changes) {
        // oxlint-disable-next-line no-await-in-loop -- each check starts the modules anew
        const { errors } = await contractErrors(config, plan.name)
        if (errors.length > 0) {
          throw new CliError(
            `${plan.name} ${plan.chosen?.module.version ?? ''} breaks the module contract (${errors.join('; ')}): nothing was updated`,
          )
        }
      }
    } else if (worked !== null) {
      // This process still runs the code from before: the new core is asked in a process of its own.
      const verdicts = await checkModulesAfresh(configPath)
      const broken = verdicts
        .filter((v) => worked.has(v.name) && v.errors.length > 0)
        .map((v) => `${v.name}: ${v.errors.join('; ')}`)
      if (broken.length > 0) {
        throw new CliError(
          `argus ${core.latest} ${core.latestCommit} with these updates breaks the module contract (${broken.join('; ')}): nothing was updated`,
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
