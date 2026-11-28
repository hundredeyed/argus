import semver from 'semver'

import pkg from '../package.json' with { type: 'json' }
import type { Config } from './config.ts'
import type { Found, Needs } from './manifest.ts'

// The version of this core, which each module's argus.core range must take in.
export const CORE_VERSION = pkg.version

// A route a module added, as GET /core/skill/<module> lists it.
export interface Endpoint {
  method: string
  url: string
  description: string
  websocket: boolean
  schema: Record<string, unknown> // the route's params, querystring, headers, body and response schemas, when given
  agent?: 'read' | 'write' // the route's schema.agent: an AI agent may call it, needing that level; absent, none may
}

export interface ModuleRecord {
  name: string
  folder: string
  dir: string
  version: string
  description: string
  core: string
  updated: string | null
  author: { name?: string; email?: string } | null
  repository: string | null
  doc: string | null // MODULE.md
  moduleRanges: Record<string, string> // name -> the versions of that module it works with
  warnings: string[]
  settings: object | null // the module's exported settings schema, set by the loader
  endpoints: Endpoint[] // filled by the loader as the module adds routes
  loaded: boolean // true once the module's code ran: only then are its endpoints known
  needs: Needs
  entry: string | null
  claimed: boolean // false: name is only the folder name, so it stands for no module
  state: 'pending' | 'running' | 'failed' | 'disabled'
  error?: string
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export interface ResolveOptions {
  enabledStores: Set<string>
  disabled: Set<string>
  coreVersion?: string // CORE_VERSION unless a test says otherwise
}

// What the config says about resolving: the stores it enables and the modules it disables.
export function resolveOptions(config: Config): ResolveOptions {
  return {
    enabledStores: new Set([
      ...(config.postgres.enabled ? ['postgres'] : []),
      ...(config.redis.enabled ? ['redis'] : []),
    ]),
    disabled: new Set(
      Object.entries(config.modules)
        .filter(([, module]) => !module.enabled)
        .map(([name]) => name),
    ),
  }
}

// Decides which modules can start and in what order. Pure: no files, no module code.
// records: every module, sorted by name then folder. order: names of the 'pending' ones, in start order.
export function resolveModules(found: Found[], opts: ResolveOptions): { records: ModuleRecord[]; order: string[] } {
  const coreVersion = opts.coreVersion ?? CORE_VERSION
  const sorted = found.toSorted((a, b) => byName(a.name, b.name) || byName(a.folder, b.folder))
  const pairs = sorted.map((f): { record: ModuleRecord; error: string | null } => ({
    record: {
      name: f.name,
      folder: f.folder,
      dir: f.dir,
      version: f.version,
      description: f.description,
      core: f.core,
      updated: f.updated,
      author: f.author,
      repository: f.repository,
      doc: f.doc,
      moduleRanges: f.moduleRanges,
      warnings: f.warnings,
      settings: null,
      endpoints: [],
      loaded: false,
      needs: f.needs,
      entry: f.entry,
      claimed: f.claimed,
      state: 'pending',
    },
    error: f.error,
  }))
  const records = pairs.map((pair) => pair.record)
  // Only claimed names count: an unclaimed record's name is just its folder's, and stands for no module.
  const claimed = records.filter((r) => r.claimed)

  const folders = new Map<string, string[]>()
  for (const r of claimed) folders.set(r.name, [...(folders.get(r.name) ?? []), r.folder])

  for (const { record: r, error } of pairs) {
    const sameName = r.claimed ? (folders.get(r.name) ?? []) : []
    if (error !== null) fail(r, error)
    else if (sameName.length > 1) fail(r, `duplicate module name "${r.name}" (folders ${sameName.join(', ')})`)
    else if (opts.disabled.has(r.name)) r.state = 'disabled'
    else if (!semver.satisfies(coreVersion, r.core, { includePrerelease: true })) {
      fail(r, `needs argus ${r.core}, and this core is ${coreVersion}`)
    } else {
      const store = r.needs.stores.find((s) => !opts.enabledStores.has(s))
      if (store !== undefined) fail(r, `needs ${store}, which is not enabled`)
    }
  }

  // Duplicates all fail, so any record of a name tells the state of that name.
  const named = new Map(claimed.map((r) => [r.name, r]))
  for (const r of records) {
    if (r.state !== 'pending') continue
    const wrong = r.needs.modules.find((need) => {
      const dep = named.get(need)
      const range = r.moduleRanges[need]
      return (
        dep !== undefined && range !== undefined && !semver.satisfies(dep.version, range, { includePrerelease: true })
      )
    })
    if (wrong !== undefined) {
      fail(r, `needs module "${wrong}" ${r.moduleRanges[wrong] ?? ''}, which is ${named.get(wrong)?.version ?? ''}`)
    }
  }
  cascade(records, named)

  // What is still pending and cannot be put in a start order waits on itself: it is in a cycle of needs, or needs a
  // module that is.
  const order = startOrder(
    records.filter((r) => r.state === 'pending'),
    named,
  )
  const ordered = new Set(order)
  for (const r of records) {
    if (r.state === 'pending' && !ordered.has(r.name)) fail(r, 'is in a cycle of needs, or needs a module that is')
  }
  return { records, order }
}

function fail(r: ModuleRecord, error: string): void {
  r.state = 'failed'
  r.error = error
}

// Fails every pending module that needs one missing, disabled or failed, until nothing changes.
function cascade(records: ModuleRecord[], named: Map<string, ModuleRecord>): void {
  let changed = true
  while (changed) {
    changed = false
    for (const r of records) {
      if (r.state !== 'pending') continue
      for (const need of r.needs.modules) {
        const dep = named.get(need)
        const why =
          dep === undefined
            ? 'is missing'
            : dep.state === 'disabled'
              ? 'is disabled'
              : dep.state === 'failed'
                ? 'failed'
                : null
        if (why !== null) {
          fail(r, `needs module "${need}", which ${why}`)
          changed = true
          break
        }
      }
    }
  }
}

// Needs first; among those ready, by name.
function startOrder(pending: ModuleRecord[], named: Map<string, ModuleRecord>): string[] {
  const order: string[] = []
  const started = new Set<string>()
  const waiting = new Set(pending.map((r) => r.name))
  while (waiting.size > 0) {
    const ready = [...waiting]
      .filter((n) => (named.get(n)?.needs.modules ?? []).every((m) => started.has(m)))
      .toSorted(byName)
    const [first] = ready
    if (first === undefined) break
    order.push(first)
    started.add(first)
    waiting.delete(first)
  }
  return order
}
