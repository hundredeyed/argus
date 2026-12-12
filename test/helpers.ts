import fs from 'node:fs'
import { STATUS_CODES } from 'node:http'
import path from 'node:path'

import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { Redis } from 'ioredis'
import pg from 'pg'

import type { Config } from '../src/config.ts'

export const TOKEN = '0123456789abcdef'.repeat(4)
export const auth = { authorization: `Bearer ${TOKEN}` }

// The body of a refusal by the core: Fastify's error shape, with the core's code.
export function refusal(statusCode: number, code: string, message: string): Record<string, unknown> {
  return { statusCode, code, error: STATUS_CODES[statusCode], message }
}
export const UNAUTHORIZED = refusal(401, 'ARGUS_UNAUTHORIZED', 'missing or wrong token')

const TMP = path.join(import.meta.dirname, '.tmp')

// No test reaches a real herdr-core: the terminals module, loaded with the repository's modules, would connect to the
// operator's own. A socket that is never there keeps it, and every process a test spawns, away; the terminals tests
// name their fake's socket in the module's settings.
process.env.HC_SOCKET = path.join(TMP, 'no-herdr-core.sock')

// No test moves the checkout it runs from: argus update, which also updates the core, is told there is no core to
// update. So is every process a test spawns; a test of the core's update names a repository made for it.
process.env.ARGUS_CORE_DIR = ''

// The spec defaults, but listening on a free port, with a fresh empty modules folder and state folder under test/.tmp.
export function testConfig(overrides: Partial<Config> = {}): Config {
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP, 'run-'))
  const modulesDir = path.join(dir, 'modules')
  fs.mkdirSync(modulesDir)
  return {
    listen: { host: '127.0.0.1', port: 0 },
    stateDir: path.join(dir, 'state'),
    modulesDir,
    moduleTimeoutMs: 10000,
    autoRestart: false,
    shutdownTimeoutMs: 10000,
    postgres: { enabled: false, url: 'postgres://argus:argus@127.0.0.1:55432/argus' },
    redis: { enabled: false, url: 'redis://127.0.0.1:56379' },
    modules: {},
    ...overrides,
  }
}

/**
 * The modules config that runs only these modules of a modules folder, with these settings, and turns every other one
 * off. A module the config does not name is enabled, so a test that points at the real modules folder must name the
 * rest: else every installed module starts too (one that polls a real service among them).
 */
export function onlyModules(modulesDir: string, wanted: Record<string, Record<string, unknown>>): Config['modules'] {
  const modules: Config['modules'] = {}
  for (const folder of fs.readdirSync(modulesDir, { withFileTypes: true })) {
    if (!folder.isDirectory() || folder.name.startsWith('.')) continue
    const manifest = path.join(modulesDir, folder.name, 'package.json')
    if (!fs.existsSync(manifest)) continue
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { argus?: { name?: unknown } }
    const name = typeof parsed.argus?.name === 'string' ? parsed.argus.name : undefined
    if (name !== undefined && !Object.hasOwn(wanted, name)) modules[name] = { enabled: false, settings: {} }
  }
  for (const [name, settings] of Object.entries(wanted)) modules[name] = { enabled: true, settings }
  return modules
}

// The core's own modules, as the workspaces of its package.json name them (modules/hello, ...): what a clean checkout
// of the core has. The modules folder may hold more, installed with argus install.
const OWN_MODULES = (
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    workspaces: string[]
  }
).workspaces.filter((w) => w.startsWith('modules/'))

// A modules folder under test/.tmp with copies of the core's own modules only, so a test sees the same modules
// whatever is installed beside them. Inside the repository, so they find the core's packages.
export function coreModules(): string {
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP, 'core-modules-'))
  for (const workspace of OWN_MODULES) {
    fs.cpSync(path.join(import.meta.dirname, '..', workspace), path.join(dir, path.basename(workspace)), {
      recursive: true,
      filter: (source) => path.basename(source) !== 'node_modules',
    })
  }
  return dir
}

export interface ModuleSpec {
  name?: string // argus.name; default: the folder name
  version?: string // default '0.1.0'
  description?: string // package.json description; default: 'the <folder> test module'
  needs?: { modules?: string[] | Record<string, string>; stores?: string[] } // a list of modules means any version
  core?: string // argus.core; default '*'
  doc?: string | null // MODULE.md; default '' (there, empty); null writes none
  argus?: unknown // replaces the whole argus field when given
  rawPackageJson?: string // replaces the whole file when given
  code?: string // content of the entry; default: 'export default async () => {}'
  file?: 'index.ts' | 'index.js' | null // default 'index.ts'; null writes no entry
}

// One folder per key, in a fresh modules folder under test/.tmp (fresh paths, since Node caches imports by path).
export async function makeModules(specs: Record<string, ModuleSpec>): Promise<string> {
  await fs.promises.mkdir(TMP, { recursive: true })
  const modulesDir = await fs.promises.mkdtemp(path.join(TMP, 'modules-'))
  for (const [folder, spec] of Object.entries(specs)) {
    const dir = path.join(modulesDir, folder)
    await fs.promises.mkdir(dir)
    const { needs } = spec
    const modules = Array.isArray(needs?.modules)
      ? Object.fromEntries(needs.modules.map((m) => [m, '*']))
      : needs?.modules
    const argus = spec.argus ?? {
      name: spec.name ?? folder,
      core: spec.core ?? '*',
      ...(needs !== undefined && { needs: { ...needs, ...(modules !== undefined && { modules }) } }),
    }
    const pkg =
      spec.rawPackageJson ??
      JSON.stringify(
        {
          name: `argus-module-${folder}`,
          version: spec.version ?? '0.1.0',
          description: spec.description ?? `the ${folder} test module`,
          private: true,
          type: 'module',
          argus,
        },
        null,
        2,
      )
    await fs.promises.writeFile(path.join(dir, 'package.json'), pkg)
    if (spec.doc !== null) await fs.promises.writeFile(path.join(dir, 'MODULE.md'), spec.doc ?? '')
    const file = spec.file === undefined ? 'index.ts' : spec.file
    if (file !== null) await fs.promises.writeFile(path.join(dir, file), spec.code ?? 'export default async () => {}')
  }
  return modulesDir
}

// The promise's outcome, or a rejection with `${what} within ${ms} ms` once that time has passed: a wait in a test
// that can fail but never hang.
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} within ${ms} ms`))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// GET with the token.
export function get(app: FastifyInstance, url: string): Promise<LightMyRequestResponse> {
  return app.inject({ url, headers: auth })
}

// Module name -> [state, error] from /core/status. For a name listed twice, read the raw list instead.
export async function status(app: FastifyInstance): Promise<Record<string, [string, string | undefined]>> {
  const modules: { name: string; state: string; error?: string }[] = (await get(app, '/core/status')).json().modules
  const map: Record<string, [string, string | undefined]> = Object.create(null)
  for (const m of modules) map[m.name] = [m.state, m.error]
  return map
}

// The order of Array#sort without a comparator: by the values' text.
export function byText(a: unknown, b: unknown): number {
  const x = String(a)
  const y = String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

// The Docker stores of docker-compose.yml.
export const PG_URL = 'postgres://argus:argus@127.0.0.1:55432/argus'
export const REDIS_URL = 'redis://127.0.0.1:56379'

const STORES_UP_MS = 1000

// True when both Docker stores answer within 1 s.
export async function storesUp(): Promise<boolean> {
  const pgClient = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: STORES_UP_MS })
  const redis = new Redis(REDIS_URL, { lazyConnect: true, retryStrategy: () => null, connectTimeout: STORES_UP_MS })
  pgClient.on('error', () => {})
  redis.on('error', () => {})
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      Promise.all([
        pgClient.connect().then(() => pgClient.query('select 1')),
        redis.connect().then(() => redis.ping()),
      ]).then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false)
        }, STORES_UP_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    await pgClient.end().catch(() => {})
    if (redis.status !== 'end') redis.disconnect() // once ended, disconnect only leaves a 2 s timer behind
  }
}

// The options argument of a test that needs the Docker stores: skipped, with the reason, when they are down.
export const needStores: { skip: string | false } = {
  skip: (await storesUp()) ? false : 'Docker stores are not running: docker compose up -d --wait',
}

// Both stores enabled, at the Docker stores.
export const withStores: Partial<Config> = {
  postgres: { enabled: true, url: PG_URL },
  redis: { enabled: true, url: REDIS_URL },
}
