# ArgusJS Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Node.js server that starts with nothing, loads modules from a `modules/` folder as ordinary Fastify plugins, offers optional Postgres and Redis, and guards every route with one token.

**Architecture:** `buildServer(config, token)` assembles one Fastify instance: WebSocket support, the access hook, a guard that answers 503 for failed or disabled modules, the stores, then the modules. The loader reads each module's `package.json`, decides which can run (pure code, no imports), and starts the rest one at a time, each in its own Fastify scope under `/api/<name>`, containing every failure. `main.ts` is the command line: config, token, listen, signals.

**Tech Stack:** Node.js 26 (runs `.ts` directly), TypeScript 7 (type check only), Fastify 5, `@fastify/websocket`, `@fastify/postgres` + `pg`, `@fastify/redis` + `ioredis`, Node's test runner, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-11-22-argusjs-core-design.md`. Read it before any task; the plan argues from it.

**Executed 2026-11-23.** Review findings changed some details below while the plan ran: `Found` and `ModuleRecord` gained `claimed`, `redactUrl` became `storeAddress`, Fastify's `pluginTimeout` is `moduleTimeoutMs + 1000` instead of 0, and only `GET /healthz` is open. The spec's section 11 lists what was built.

## Global Constraints

- Node 26 or later. `node` is not on PATH in a non-interactive shell here: start every shell with `export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH`.
- ES modules only (`"type": "module"`). Imports of local files name the `.ts` extension.
- Erasable TypeScript only: no enums, namespaces or parameter properties. No build step, no `dist/`.
- Type errors never stop a start; `npm run check` (`tsc --noEmit`) must pass at the end of every task.
- Module code is imported by its real path under the modules folder, never through `node_modules`.
- Follow the `fastify-best-practices` skill in `.claude/skills/` where the spec and this plan are silent.
- Defaults, verbatim from the spec: listen `127.0.0.1:7700`; `moduleTimeoutMs` 10000; `shutdownTimeoutMs` 10000; Postgres `postgres://argus:argus@127.0.0.1:55432/argus`; Redis `redis://127.0.0.1:56379`; state folder `$XDG_STATE_HOME/argusjs`, else `~/.local/state/argusjs`; both stores disabled.
- Module names match `[a-z][a-z0-9-]*`. Module routes live under `/api/<name>/`.
- The core's own refusals have one shape: `{"error":{"kind":…,"message":…}}`, `kind` one of `unauthorized` (401), `not_found` (404), `module_failed` (503), `module_disabled` (503).
- The log never contains the token.
- Do not read or copy from `../Argus`.
- Tests run with `npm test` (`node --test --test-concurrency=1 "test/**/*.test.ts"`). Tests that need the stores are skipped with a reason when the Docker stores are not running, never passed.

Four Fastify behaviours were checked before this plan was written (Fastify 5.12.8, `@fastify/websocket` 11.3.7). Do not rediscover them:

1. An error that reaches Fastify from a plugin poisons the whole start: every later `register` rejects with it. A module's failure must be caught inside its own wrapper.
2. A plugin a module registers inside itself and does not await fails after the module's function returned. A callback given to `scope.after((err) => …)` in the wrapper receives that error and handles it; the start continues.
3. The access hook must be added **after** `@fastify/websocket` is registered. Added before it, a refused WebSocket upgrade makes `app.close()` never finish.
4. A WebSocket client that offers protocols and gets none selected fails on its side but leaves the server waiting at close. So a token sent as a subprotocol is accepted only together with one more protocol.

## Review Focus

Inputs the spec implies but does not list; each has a test in the task named.

1. An `Authorization` header that is malformed, or a token of another length: 401, never 500 (Task 2).
2. A path that only starts with a failed module's name (`/api/notesx/`) is not answered 503, while `/api/notes` and `/api/notes?x=1` are (Task 5).
3. A modules folder that does not exist, a stray file in it, a `package.json` that is not valid JSON: the server starts (Task 4).
4. A module named like a built-in object key (`constructor`): it loads, and `app.modules` shows no inherited keys (Task 5).
5. The port is already in use: one line `argus: …` on stderr and exit code 1, no stack trace (Task 8).

## File Structure

```
package.json                 root package; workspaces: modules/*; scripts
tsconfig.json                type check only; paths: argus -> src/module.ts
docker-compose.yml           Postgres and Redis
argus.config.example.json    both stores enabled
README.md
src/errors.ts                StartError, ErrorKind, errorBody
src/config.ts                loadConfig
src/token.ts                 readOrCreateToken
src/auth.ts                  checkAccess, selectProtocol (pure)
src/manifest.ts              findModules: read package.json files
src/resolve.ts               resolveModules: decide and order (pure)
src/loader.ts                startModules: import, register, contain
src/stores.ts                connectStores, redactUrl
src/server.ts                buildServer: assembles everything; core routes
src/module.ts                types for module authors, imported as 'argus'
src/main.ts                  command line, signals, exit codes
modules/hello/               example: routes, WebSocket, API, settings
modules/notes/               example: needs hello and postgres; optional redis
test/helpers.ts              testConfig, makeModules, auth header, storesUp
test/*.test.ts
```

---

### Task 1: Project scaffold and config

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/errors.ts`, `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:

```ts
// src/errors.ts
export class StartError extends Error {}          // a start refused with a message for the operator
export type ErrorKind = 'unauthorized' | 'not_found' | 'module_failed' | 'module_disabled'
export function errorBody(kind: ErrorKind, message: string): { error: { kind: ErrorKind; message: string } }

// src/config.ts
export interface StoreConfig { enabled: boolean; url: string }
export interface ModuleConfig { enabled: boolean; settings: Record<string, unknown> }
export interface Config {
  listen: { host: string; port: number }
  stateDir: string            // absolute
  modulesDir: string          // absolute
  moduleTimeoutMs: number
  shutdownTimeoutMs: number
  postgres: StoreConfig
  redis: StoreConfig
  modules: Record<string, ModuleConfig>
}
export function loadConfig(opts?: { path?: string; cwd?: string; env?: NodeJS.ProcessEnv }): Config
```

- [ ] **Step 1: Scaffold.** `package.json`: name `argusjs`, version `0.1.0`, `private`, `"type": "module"`, `"workspaces": ["modules/*"]`, `"engines": {"node": ">=26"}`. Scripts: `start` = `node src/main.ts`, `token` = `node src/main.ts token`, `test` = `node --test --test-concurrency=1 "test/**/*.test.ts"`, `check` = `tsc --noEmit`. Dependencies: `fastify@^5.12.8`, `@fastify/websocket@^11.3.7`, `@fastify/postgres@^6.1.2`, `@fastify/redis@^9.0.1`, `pg@^8.23.1`, `ioredis@^6.0.0`. Dev: `typescript@^7.0.2`, `@types/node@^26`, `@types/pg`, `@types/ws`. `tsconfig.json` compilerOptions: `target ESNext`, `module NodeNext`, `moduleResolution NodeNext`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`, `strict`, `skipLibCheck`, `types: ["node"]`, `paths: {"argus": ["./src/module.ts"]}`; `include: ["src", "modules", "test"]`. `.gitignore`: `node_modules`, `test/.tmp`, `argus.config.json`. Create an empty `modules/.gitkeep`. Run `npm install`.

- [ ] **Step 2: Write the failing tests** in `test/config.test.ts`. Each test writes a config file into a fresh `mkdtemp` folder `dir` and calls `loadConfig`.

```ts
test('no file: all defaults', () => {
  const c = loadConfig({ cwd: dir, env: { HOME: '/home/u' } })
  assert.deepEqual(c.listen, { host: '127.0.0.1', port: 7700 })
  assert.equal(c.stateDir, '/home/u/.local/state/argusjs')
  assert.equal(c.modulesDir, path.join(dir, 'modules'))
  assert.equal(c.moduleTimeoutMs, 10000)
  assert.equal(c.shutdownTimeoutMs, 10000)
  assert.deepEqual(c.postgres, { enabled: false, url: 'postgres://argus:argus@127.0.0.1:55432/argus' })
  assert.deepEqual(c.redis, { enabled: false, url: 'redis://127.0.0.1:56379' })
  assert.deepEqual(c.modules, {})
})
test('XDG_STATE_HOME wins over HOME', () => {
  assert.equal(loadConfig({ cwd: dir, env: { HOME: '/home/u', XDG_STATE_HOME: '/x' } }).stateDir, '/x/argusjs')
})
test('a partial section keeps the other defaults', () => {
  write('argus.config.json', { postgres: { enabled: true }, listen: { port: 1 }, modules: { hello: { settings: { greeting: 'hi' } } } })
  const c = loadConfig({ cwd: dir, env })
  assert.deepEqual(c.postgres, { enabled: true, url: 'postgres://argus:argus@127.0.0.1:55432/argus' })
  assert.deepEqual(c.listen, { host: '127.0.0.1', port: 1 })
  assert.deepEqual(c.modules.hello, { enabled: true, settings: { greeting: 'hi' } })
})
test('relative paths resolve against the config file folder', () => {
  write('sub/c.json', { modulesDir: './m', stateDir: 'state' })
  const c = loadConfig({ path: path.join(dir, 'sub/c.json'), cwd: '/elsewhere', env })
  assert.equal(c.modulesDir, path.join(dir, 'sub/m'))
  assert.equal(c.stateDir, path.join(dir, 'sub/state'))
})
test('ARGUS_CONFIG names the file; opts.path wins over it', () => { /* two files with different ports; assert which port */ })
test('refusals name the problem', () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ lisen: {} }, /unknown config key "lisen"/],
    [{ listen: { prot: 1 } }, /unknown config key "listen.prot"/],
    [{ listen: { port: '7700' } }, /"listen.port" must be an integer from 0 to 65535/],
    [{ listen: { port: 70000 } }, /"listen.port" must be an integer from 0 to 65535/],
    [{ moduleTimeoutMs: 0 }, /"moduleTimeoutMs" must be a positive integer/],
    [{ postgres: { enabled: 'yes' } }, /"postgres.enabled" must be true or false/],
    [{ redis: { url: 5 } }, /"redis.url" must be a string/],
    [{ modules: { hello: { enabled: 1 } } }, /"modules.hello.enabled" must be true or false/],
    [{ modules: { hello: { settings: [] } } }, /"modules.hello.settings" must be an object/],
    [[], /must contain a JSON object/],
  ]
  for (const [value, message] of cases) { write('argus.config.json', value); assert.throws(() => loadConfig({ cwd: dir, env }), (e) => e instanceof StartError && message.test(e.message)) }
})
test('invalid JSON names the file', () => { /* file content "{", expect StartError matching /argus\.config\.json is not valid JSON/ */ })
test('a named file that does not exist is refused', () => { /* opts.path missing -> StartError /config file .* does not exist/ */ })
test('neither HOME nor XDG_STATE_HOME and no stateDir is refused', () => { /* env {} -> StartError /stateDir/ */ })
```

- [ ] **Step 3: Run** `npm test` — expect FAIL: cannot find `src/config.ts`.

- [ ] **Step 4: Implement `src/errors.ts` and `src/config.ts`.** File choice: `opts.path`, else `env.ARGUS_CONFIG`, else `<cwd>/argus.config.json` if it exists, else no file. Unknown keys are refused at the top level and inside `listen`, `postgres`, `redis` and each `modules.<name>`. `~` is not expanded. Validation is hand-written; no schema library.

- [ ] **Step 5: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 6: Commit** `chore: scaffold and config`.

---

### Task 2: Token and access rules

**Files:**
- Create: `src/token.ts`, `src/auth.ts`
- Test: `test/token.test.ts`, `test/auth.test.ts`

**Interfaces:**
- Consumes: `StartError` (Task 1).
- Produces:

```ts
// src/token.ts
export function readOrCreateToken(stateDir: string): { token: string; file: string; created: boolean }

// src/auth.ts
import type { IncomingHttpHeaders } from 'node:http'
export const TOKEN_PROTOCOL_PREFIX = 'argus-token.'
export type Access = { ok: true } | { ok: false; message: string }
export function checkAccess(headers: IncomingHttpHeaders, token: string): Access
export function selectProtocol(protocols: Set<string>): string | false
```

- [ ] **Step 1: Write the failing tests.**

```ts
// test/token.test.ts
test('creates a 64-hex token once, mode 0600, in a 0700 folder', () => {
  const a = readOrCreateToken(path.join(dir, 'deep/state'))
  assert.match(a.token, /^[0-9a-f]{64}$/); assert.equal(a.created, true)
  assert.equal(a.file, path.join(dir, 'deep/state/token'))
  assert.equal(fs.statSync(a.file).mode & 0o777, 0o600)
  const b = readOrCreateToken(path.join(dir, 'deep/state'))
  assert.equal(b.token, a.token); assert.equal(b.created, false)
})
test('an empty token file is refused, not replaced', () => { /* write '' -> StartError naming the file; file still empty */ })

// test/auth.test.ts
const T = 'a'.repeat(64)
const ok = (h) => assert.deepEqual(checkAccess(h, T), { ok: true })
const no = (h) => assert.equal(checkAccess(h, T).ok, false)
test('bearer header', () => {
  ok({ authorization: `Bearer ${T}` }); ok({ authorization: `bearer ${T}` }); ok({ authorization: `BEARER   ${T}` })
  no({}); no({ authorization: T }); no({ authorization: 'Bearer' }); no({ authorization: 'Bearer ' })
  no({ authorization: `Bearer ${T}x` }); no({ authorization: 'Bearer short' }); no({ authorization: `Basic ${T}` })
})
test('subprotocol token only on a WebSocket upgrade, and only with a second protocol', () => {
  const up = { upgrade: 'websocket' }
  ok({ ...up, 'sec-websocket-protocol': `argus, argus-token.${T}` })
  ok({ ...up, 'sec-websocket-protocol': `argus-token.${T},chat` })
  no({ 'sec-websocket-protocol': `argus, argus-token.${T}` })            // not an upgrade
  no({ ...up, 'sec-websocket-protocol': `argus, argus-token.${T}x` })
  const alone = checkAccess({ ...up, 'sec-websocket-protocol': `argus-token.${T}` }, T)
  assert.equal(alone.ok, false); assert.match(alone.message, /offer one more protocol/)
})
test('selectProtocol never selects the token entry', () => {
  assert.equal(selectProtocol(new Set([`argus-token.${T}`, 'argus', 'chat'])), 'argus')
  assert.equal(selectProtocol(new Set([`argus-token.${T}`])), false)
  assert.equal(selectProtocol(new Set()), false)
})
```

- [ ] **Step 2: Run** — expect FAIL: modules not found.

- [ ] **Step 3: Implement.** Token: 32 bytes from `crypto.randomBytes`, hex; folder created with mode 0700; file written with flag `wx` and mode 0600; an existing file is read and trimmed. Comparison: `crypto.timingSafeEqual` over SHA-256 digests of both sides, so lengths never matter. The default refusal message is `missing or wrong token`.

- [ ] **Step 4: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 5: Commit** `feat: token and access rules`.

---

### Task 3: Server skeleton

**Files:**
- Create: `src/server.ts`, `test/helpers.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: `Config`, `errorBody`, `checkAccess`, `selectProtocol`.
- Produces:

```ts
// src/server.ts
import type { FastifyInstance, FastifyServerOptions } from 'fastify'
export interface BuildOptions { config: Config; token: string; logger?: FastifyServerOptions['logger'] }
export async function buildServer(opts: BuildOptions): Promise<FastifyInstance>   // resolved after app.ready()

// test/helpers.ts
export const TOKEN: string                       // 64 hex chars
export const auth: { authorization: string }     // Bearer TOKEN
export function testConfig(overrides?: Partial<Config>): Config
//   defaults, but: port 0, modulesDir = a fresh empty folder under test/.tmp, stateDir under test/.tmp
```

- [ ] **Step 1: Write the failing tests** in `test/server.test.ts`. Every test closes its app in `after`/`finally`.

```ts
test('starts with no stores and an empty modules folder', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  const r = await app.inject({ url: '/core/status', headers: auth })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.json(), { version: '0.1.0', stores: { postgres: false, redis: false }, modules: [] })
})
test('/healthz is open', async () => { /* 200, {"status":"ok"} with no header */ })
test('everything else needs the token', async () => {
  for (const [method, url] of [['GET', '/core/status'], ['GET', '/nope'], ['POST', '/api/x/y'], ['HEAD', '/core/status'], ['OPTIONS', '/core/status']]) {
    const r = await app.inject({ method, url })
    assert.equal(r.statusCode, 401)
    if (method !== 'HEAD') assert.deepEqual(r.json(), { error: { kind: 'unauthorized', message: 'missing or wrong token' } })
  }
})
test('an unknown path with the token is 404 not_found', async () => {
  const r = await app.inject({ url: '/nope', headers: auth })
  assert.equal(r.statusCode, 404); assert.equal(r.json().error.kind, 'not_found')
})
test('a refused WebSocket upgrade does not keep the server from closing', async () => {
  // listen on port 0; new WebSocket(`ws://127.0.0.1:${port}/core/status`) with no token -> 'error' event;
  // then await app.close() must resolve within 2 s (race it against a timer that fails the test)
})
```

- [ ] **Step 2: Run** — expect FAIL: `src/server.ts` not found.

- [ ] **Step 3: Implement `buildServer`.** Order matters (see the checked behaviours):

1. `Fastify({ logger: opts.logger ?? false, pluginTimeout: 0, forceCloseConnections: true })`.
2. `await app.register(websocket, { options: { handleProtocols: selectProtocol } })`.
3. `onRequest` hook, added after step 2: skip when the path is exactly `/healthz`; otherwise `checkAccess(request.headers, token)`, and on refusal reply 401 with `errorBody('unauthorized', message)`.
4. `setNotFoundHandler`: 404 with `errorBody('not_found', 'no route <METHOD> <path>')`.
5. `GET /healthz`, `GET /core/status`. The version comes from the root `package.json` (JSON import).
6. `await app.ready()`.

Tasks 5 and 6 add the stores and the modules between steps 5 and 6.

- [ ] **Step 4: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 5: Commit** `feat: server skeleton with access check`.

---

### Task 4: Finding and resolving modules

**Files:**
- Create: `src/manifest.ts`, `src/resolve.ts`
- Modify: `test/helpers.ts` (add `makeModules`)
- Test: `test/manifest.test.ts`, `test/resolve.test.ts`

**Interfaces:**
- Produces:

```ts
// src/manifest.ts
export interface Needs { modules: string[]; stores: string[] }
export interface Found {
  folder: string          // folder name under modulesDir
  dir: string             // absolute
  name: string            // argus.name when valid, else the folder name
  version: string         // package.json version, '' when absent
  needs: Needs
  entry: string | null    // absolute path of index.ts, else index.js, else null
  error: string | null    // why this cannot be a module
}
export async function findModules(modulesDir: string, warn: (message: string) => void): Promise<Found[]>   // sorted by folder

// src/resolve.ts
export interface ModuleRecord {
  name: string; folder: string; dir: string; version: string; needs: Needs; entry: string | null
  state: 'pending' | 'running' | 'failed' | 'disabled'
  error?: string
}
export function resolveModules(found: Found[], opts: { enabledStores: Set<string>; disabled: Set<string> }):
  { records: ModuleRecord[]; order: string[] }
//   records: every module, sorted by name then folder. order: names of the 'pending' ones, in start order.

// test/helpers.ts
export interface ModuleSpec {
  name?: string                       // argus.name; default: the folder name
  version?: string                    // default '0.1.0'
  needs?: { modules?: string[]; stores?: string[] }
  argus?: unknown                     // replaces the whole argus field when given
  rawPackageJson?: string             // replaces the whole file when given
  code?: string                       // content of the entry; default: 'export default async () => {}'
  file?: 'index.ts' | 'index.js' | null   // default 'index.ts'; null writes no entry
}
export async function makeModules(specs: Record<string, ModuleSpec>): Promise<string>
//   writes one folder per key into a fresh folder under test/.tmp and returns that folder (a modulesDir)
```

- [ ] **Step 1: Write the failing tests.**

```ts
// test/manifest.test.ts
test('reads name, version, needs and entry', async () => {
  const dir = await makeModules({ 'folder-a': { name: 'alpha', version: '1.2.3', needs: { modules: ['b'], stores: ['postgres'] } }, b: { file: 'index.js' } })
  const [a, b] = await findModules(dir, () => {})
  assert.deepEqual({ folder: a.folder, name: a.name, version: a.version, needs: a.needs, error: a.error },
    { folder: 'folder-a', name: 'alpha', version: '1.2.3', needs: { modules: ['b'], stores: ['postgres'] }, error: null })
  assert.equal(a.entry, path.join(dir, 'folder-a/index.ts')); assert.equal(b.entry, path.join(dir, 'b/index.js'))
  assert.deepEqual(b.needs, { modules: [], stores: [] })
})
test('index.ts wins over index.js', async () => { /* folder with both files */ })
test('invalid manifests carry a reason and keep the folder name', async () => {
  const cases: Array<[ModuleSpec, RegExp]> = [
    [{ rawPackageJson: '{' }, /package\.json is not valid JSON/],
    [{ argus: { name: 'Bad_Name' } }, /argus\.name must match \[a-z\]\[a-z0-9-\]\*/],
    [{ argus: {} }, /argus\.name must match/],
    [{ argus: { name: 'x', needs: { modules: 'a' } } }, /argus\.needs\.modules must be a list of module names/],
    [{ argus: { name: 'x', needs: { stores: ['mysql'] } } }, /unknown store "mysql" \(known: postgres, redis\)/],
    [{ file: null }, /no index\.ts or index\.js/],
  ]
  for (const [spec, reason] of cases) { const [f] = await findModules(await makeModules({ m: spec }), () => {}); assert.match(f.error ?? '', reason); assert.equal(f.folder, 'm') }
})
test('what is not a module is skipped', async () => {
  // a folder with no package.json, a folder whose package.json has no argus field: skipped, one warning each naming the folder
  // a plain file, a folder named .git, a folder named node_modules: skipped, no warning
})
test('a modules folder that does not exist is no modules', async () => {
  assert.deepEqual(await findModules(path.join(os.tmpdir(), 'argus-nope-' + Date.now()), () => {}), [])
})

// test/resolve.test.ts — build Found values with a small local helper f(name, needs?, extra?)
const run = (found, stores = [], disabled = []) => resolveModules(found, { enabledStores: new Set(stores), disabled: new Set(disabled) })
const state = (r, name) => { const m = r.records.find((x) => x.name === name); return [m.state, m.error] }
test('order: needs first, then by name', () => {
  assert.deepEqual(run([f('zeta'), f('alpha', { modules: ['zeta'] }), f('beta')]).order, ['beta', 'zeta', 'alpha'])
})
test('a store that is not enabled', () => {
  const r = run([f('notes', { stores: ['postgres'] })], ['redis'])
  assert.deepEqual(state(r, 'notes'), ['failed', 'needs postgres, which is not enabled']); assert.deepEqual(r.order, [])
  assert.deepEqual(run([f('notes', { stores: ['postgres'] })], ['postgres']).order, ['notes'])
})
test('a needed module that is missing, disabled or failed, and the cascade', () => {
  const r = run([f('a', { modules: ['ghost'] }), f('b', { modules: ['off'] }), f('off'), f('c', { modules: ['a'] })], [], ['off'])
  assert.deepEqual(state(r, 'a'), ['failed', 'needs module "ghost", which is missing'])
  assert.deepEqual(state(r, 'b'), ['failed', 'needs module "off", which is disabled'])
  assert.deepEqual(state(r, 'off'), ['disabled', undefined])
  assert.deepEqual(state(r, 'c'), ['failed', 'needs module "a", which failed'])
})
test('an invalid manifest fails with its reason, even when disabled', () => { /* f('m', {}, { error: 'no index.ts or index.js' }), disabled ['m'] -> ['failed', 'no index.ts or index.js'] */ })
test('two modules with one name both fail', () => {
  const r = run([f('dup', {}, { folder: 'one' }), f('dup', {}, { folder: 'two' }), f('user', { modules: ['dup'] })])
  assert.equal(r.records.filter((m) => m.name === 'dup').length, 2)
  for (const m of r.records.filter((m) => m.name === 'dup')) assert.deepEqual([m.state, m.error], ['failed', 'duplicate module name "dup" (folders one, two)'])
  assert.deepEqual(state(r, 'user'), ['failed', 'needs module "dup", which failed'])
})
test('a cycle fails all its members, and those that need them', () => {
  const r = run([f('a', { modules: ['b'] }), f('b', { modules: ['a'] }), f('c', { modules: ['a'] }), f('self', { modules: ['self'] }), f('ok')])
  assert.deepEqual(state(r, 'a'), ['failed', 'dependency cycle: a -> b -> a'])
  assert.deepEqual(state(r, 'b'), ['failed', 'dependency cycle: a -> b -> a'])
  assert.deepEqual(state(r, 'c'), ['failed', 'needs module "a", which failed'])
  assert.deepEqual(state(r, 'self'), ['failed', 'dependency cycle: self -> self'])
  assert.deepEqual(r.order, ['ok'])
})
```

- [ ] **Step 2: Run** — expect FAIL: modules not found.

- [ ] **Step 3: Implement.** `findModules` runs no module code. `resolveModules` checks in this order, first match wins: invalid manifest; duplicate name; disabled; store not enabled; needed module missing, disabled or failed (repeat until nothing changes); cycle. A cycle is written from its alphabetically first member.

- [ ] **Step 4: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 5: Commit** `feat: find and resolve modules`.

---

### Task 5: The loader

**Files:**
- Create: `src/loader.ts`, `src/module.ts`
- Modify: `src/server.ts`
- Test: `test/loader.test.ts`

**Interfaces:**
- Consumes: `findModules`, `resolveModules`, `ModuleRecord`, `Config`, `errorBody`, `makeModules`, `testConfig`.
- Produces:

```ts
// src/module.ts — imported by modules as 'argus', types only
import type { FastifyInstance } from 'fastify'
import type {} from '@fastify/postgres'
import type {} from '@fastify/redis'
import type {} from '@fastify/websocket'
export interface ArgusModules {}        // each module adds its API by declaration merging
export type ArgusModule<Api extends object | void = void, Settings = Record<string, unknown>> =
  (app: FastifyInstance, settings: Settings) => Promise<Api>
declare module 'fastify' { interface FastifyInstance { modules: ArgusModules } }

// src/loader.ts
export async function startModules(app: FastifyInstance, records: ModuleRecord[], order: string[],
  opts: { timeoutMs: number; settings: (name: string) => Record<string, unknown> }): Promise<void>
//   sets each ordered record's state to 'running' or 'failed' (with error); never throws
```

`/core/status` now lists modules: `{ name, folder, version, state, error?, needs }`, sorted as `records`.

- [ ] **Step 1: Write the failing tests** in `test/loader.test.ts`. Helper: `start(specs, overrides?)` = `buildServer({ config: testConfig({ modulesDir: await makeModules(specs), ...overrides }), token: TOKEN })`; `await status(app)` returns a map name → `[state, error]` from `/core/status`; `get(app, url)` injects with the token. Module code that must prove it was imported pushes its name to `globalThis.__argusImported` (an array the test resets).

```ts
test('a module serves routes under its prefix and gets its settings', async () => {
  const app = await start({ hi: { code: `export default async (app, settings) => { app.get('/', async () => settings) }` } },
    { modules: { hi: { enabled: true, settings: { greeting: 'yo' } } } })
  assert.deepEqual((await get(app, '/api/hi/')).json(), { greeting: 'yo' })
  assert.deepEqual((await status(app)).hi, ['running', undefined])
})
test('index.js loads like index.ts', async () => { /* file: 'index.js', same assertions */ })
test('typed TypeScript in a module runs', async () => { /* code uses `const n: number = 1` and an interface */ })
test('a module sees exactly the modules it declared', async () => {
  const app = await start({
    a: { code: `export default async () => ({ hi: () => 'a' })` },
    b: { code: `export default async () => ({})` },
    c: { needs: { modules: ['a'] }, code: `export default async (app) => { app.get('/', async () => ({ keys: Object.keys(app.modules), hi: app.modules.a.hi(), inherited: 'constructor' in app.modules })) }` },
  })
  assert.deepEqual((await get(app, '/api/c/')).json(), { keys: ['a'], hi: 'a', inherited: false })
})
test('modules start after their needs, whatever their folder names', async () => {
  // folder 'a-first' holds module zeta, which needs alpha; folder 'z-last' holds module alpha with API { v: 1 }
  // zeta's start function reads app.modules.alpha.v and answers it on GET /; expect 1, both running
})
test('hooks and decorators stay inside a module', async () => {
  // a: adds an onRequest hook that sets reply header x-a, and decorates 'secret'
  // b: route answers { secret: app.hasDecorator('secret') }
  // GET /api/b/ -> { secret: false } and no x-a header; GET /api/a/ has x-a
})
test('a module named constructor works', async () => { /* name 'constructor', route answers 200; status lists it running */ })
test('each start failure is contained', async () => {
  const cases: Record<string, [ModuleSpec, RegExp]> = {
    'bad-import': [{ code: `throw new Error('top')` }, /^import failed: top/],
    'bad-syntax': [{ code: `export default async ( => {}` }, /^import failed: /],
    'no-function': [{ code: `export default 42` }, /^default export is not a function$/],
    throws: [{ code: `export default async (app) => { app.get('/early', async () => 'x'); throw new Error('boom') }` }, /^start failed: boom$/],
    hangs: [{ code: `export default () => new Promise(() => {})` }, /^did not finish starting within 200 ms$/],
    'hangs-import': [{ code: `await new Promise(() => {})` }, /^did not finish starting within 200 ms$/],
    nested: [{ code: `export default async (app) => { app.register(async () => { throw new Error('inner') }); return { x: 1 } }` }, /^start failed: inner$/],
    'returns-number': [{ code: `export default async () => 7` }, /^returned a number; a module returns an object or nothing$/],
    'returns-null': [{ code: `export default async () => null` }, /^returned null; a module returns an object or nothing$/],
    'returns-array': [{ code: `export default async () => []` }, /^returned an array; a module returns an object or nothing$/],
    'returns-function': [{ code: `export default async () => () => 1` }, /^returned a function; a module returns an object or nothing$/],
  }
  const specs = Object.fromEntries(Object.entries(cases).map(([k, [spec]]) => [k, spec]))
  specs.good = { code: `export default async (app) => { app.get('/', async () => 'ok') }` }
  specs.wants = { needs: { modules: ['nested'] }, code: `globalThis.__argusImported.push('wants'); export default async () => {}` }
  const app = await start(specs, { moduleTimeoutMs: 200 })
  const s = await status(app)
  for (const [name, [, reason]] of Object.entries(cases)) { assert.equal(s[name][0], 'failed', name); assert.match(s[name][1], reason, name) }
  assert.equal((await get(app, '/api/good/')).body, 'ok')
  assert.deepEqual(s.wants, ['failed', 'needs module "nested", which failed'])
  assert.deepEqual(globalThis.__argusImported, [])                     // never imported
})
test('a failed module answers 503 on every path, exactly its prefix', async () => {
  // modules: notes (throws after registering /early), notesx (good, GET / -> 'x')
  for (const url of ['/api/notes', '/api/notes/', '/api/notes/early', '/api/notes/other', '/api/notes?x=1']) {
    const r = await get(app, url); assert.equal(r.statusCode, 503)
    assert.deepEqual(r.json(), { error: { kind: 'module_failed', message: 'notes: start failed: boom' } })
  }
  assert.equal((await get(app, '/api/notesx/')).body, 'x')
  assert.equal((await app.inject({ url: '/api/notes/early' })).statusCode, 401)   // the token still comes first
})
test('a disabled module is not imported and answers 503 module_disabled', async () => {
  // config modules: { off: { enabled: false } }; status ['disabled', undefined]; GET /api/off/x -> 503,
  // { error: { kind: 'module_disabled', message: 'off: disabled in the config' } }; __argusImported stays empty
})
test('invalid and duplicate modules are listed, with their folders', async () => { /* status has two entries named dup with folders one/two, both failed */ })
test('onClose of a failed module still runs', async () => { /* module adds onClose pushing to a global, then throws; after app.close() the global has it */ })
test('request log lines carry the module name', async () => {
  // buildServer with logger: { level: 'info', stream } where stream collects lines; GET /api/hi/;
  // some collected line has module === 'hi' and a reqId
})
test('a config entry for a module that is not in the folder is logged as a warning', async () => { /* collected line with level 40 naming the module */ })
```

- [ ] **Step 2: Run** — expect FAIL: `src/loader.ts` not found.

- [ ] **Step 3: Implement `src/module.ts`** exactly as in Interfaces.

- [ ] **Step 4: Implement `startModules`.** For each name in `order`: if a needed module is not `running`, fail it with `needs module "<x>", which failed` and do not import it. Otherwise import `pathToFileURL(record.entry).href` and register the wrapper below. The timeout applies once to the import and once to the start. The mechanism is fixed; it is the one that was checked:

```ts
await app.register(async (scope) => {
  scope.decorate('modules', view)                    // null-prototype, frozen: only the declared needs
  scope.setChildLoggerFactory((logger, bindings, o) => logger.child({ ...bindings, module: record.name }, o))
  try {
    const api = await withTimeout(plugin(scope, settings), opts.timeoutMs)
    assertApi(api)                                   // undefined, or a non-null, non-array, non-function object
    scope.after((err) => {                           // also receives failures of plugins the module registered inside
      if (err) fail(record, `start failed: ${err.message}`)
      else { if (api) apis[record.name] = api; record.state = 'running' }
    })
  } catch (err) { fail(record, …) }                  // nothing may escape to Fastify
}, { prefix: `/api/${record.name}` })
```

`apis` is a null-prototype object private to the loader. A failure is logged at error level with the module name and reason.

- [ ] **Step 5: Wire into `buildServer`** between the core routes and `ready()`: `findModules(config.modulesDir, warn)`; `resolveModules` with the enabled stores and the names whose config says `enabled: false`; warn for each `config.modules` key that names no found module; `startModules`. Add a second `onRequest` hook right after the access hook: when the path is `/api/<name>` or starts with `/api/<name>/` (query string ignored) and a record of that name is `failed` or `disabled`, reply 503 with `errorBody('module_failed', '<name>: <error>')` or `errorBody('module_disabled', '<name>: disabled in the config')`. The hook reads the records at request time.

- [ ] **Step 6: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 7: Commit** `feat: module loader`.

---

### Task 6: Stores

**Files:**
- Create: `docker-compose.yml`, `src/stores.ts`
- Modify: `src/server.ts`, `test/helpers.ts`
- Test: `test/stores.test.ts`

**Interfaces:**
- Consumes: `Config`, `StartError`.
- Produces:

```ts
// src/stores.ts
export const STORE_CONNECT_TIMEOUT_MS = 5000
export function redactUrl(url: string): string                       // password replaced by ***
export async function connectStores(app: FastifyInstance, config: Pick<Config, 'postgres' | 'redis'>): Promise<void>
//   throws StartError when an enabled store cannot be reached; afterwards app.pg / app.redis exist

// test/helpers.ts
export const PG_URL = 'postgres://argus:argus@127.0.0.1:55432/argus'
export const REDIS_URL = 'redis://127.0.0.1:56379'
export async function storesUp(): Promise<boolean>                   // both answer within 1 s
export const needStores: { skip: string | false }                    // { skip: 'Docker stores are not running: docker compose up -d --wait' } when down
export const withStores: Partial<Config>                             // postgres and redis enabled at the URLs above
```

- [ ] **Step 1: Write `docker-compose.yml`.** `name: argusjs`. `postgres:18` with user, password and database `argus`, port `127.0.0.1:55432:5432`, volume `argusjs-pg:/var/lib/postgresql`, health check `pg_isready -U argus -d argus`. `redis:8.10`, port `127.0.0.1:56379:6379`, volume `argusjs-redis:/data`, health check `redis-cli ping`. Run `docker compose up -d --wait`.

- [ ] **Step 2: Write the failing tests.**

```ts
test('redactUrl hides the password only', () => {
  assert.equal(redactUrl('postgres://argus:s3cret@127.0.0.1:55432/argus'), 'postgres://argus:***@127.0.0.1:55432/argus')
  assert.equal(redactUrl('redis://127.0.0.1:56379'), 'redis://127.0.0.1:56379')
})
test('an enabled Postgres that is unreachable stops the start', async () => {
  await assert.rejects(buildServer({ config: testConfig({ postgres: { enabled: true, url: 'postgres://argus:pw@127.0.0.1:1/argus' } }), token: TOKEN }),
    (e) => e instanceof StartError && /^postgres is enabled but cannot be reached at postgres:\/\/argus:\*\*\*@127\.0\.0\.1:1\/argus: /.test(e.message))
})
test('an enabled Redis that is unreachable stops the start', async () => { /* redis://127.0.0.1:1 -> /^redis is enabled but cannot be reached at redis:\/\/127\.0\.0\.1:1: / ; must reject within 6 s */ })
test('disabled stores are never contacted', async () => { /* url on port 1, enabled false: buildServer resolves; app.hasDecorator('pg') === false */ })
test('enabled stores are decorated and listed', needStores, async () => {
  const app = await buildServer({ config: testConfig(withStores), token: TOKEN })
  assert.equal((await app.pg.query('select 1 as n')).rows[0].n, 1)
  assert.equal(await app.redis.ping(), 'PONG')
  assert.deepEqual((await app.inject({ url: '/core/status', headers: auth })).json().stores, { postgres: true, redis: true })
})
test('a module sees the stores and a store need is met', needStores, async () => {
  // module with needs.stores ['postgres','redis'] whose route answers { pg: app.hasDecorator('pg'), redis: app.hasDecorator('redis') } -> both true, state running
})
test('modules close before the stores', needStores, async () => {
  // module onClose does `await app.pg.query('select 1')` and `await app.redis.ping()` and records success in a global; after app.close() the global says both worked
})
```

- [ ] **Step 3: Run** — expect FAIL.

- [ ] **Step 4: Implement `connectStores`** and call it in `buildServer` after the core routes and before the modules. For each enabled store: first a probe with its own short-lived client, limited to `STORE_CONNECT_TIMEOUT_MS` (Postgres: `pg.Client` connect, `select 1`, end; Redis: `ioredis` with `lazyConnect: true`, `retryStrategy: () => null`, `connectTimeout`, then `connect`, `ping`, `disconnect`). A failed probe throws `StartError('<store> is enabled but cannot be reached at <redacted url>: <reason>')`. Only then register `@fastify/postgres` with `{ connectionString }` or `@fastify/redis` with `{ url }`. The probe exists because `@fastify/postgres` does not connect at registration and `@fastify/redis` retries forever against a closed port. When `buildServer` throws, it closes the Fastify instance first.

- [ ] **Step 5: Run** `npm test && npm run check` — expect PASS, with no skipped tests while the Docker stores run.

- [ ] **Step 6: Commit** `feat: optional postgres and redis`.

---

### Task 7: Example modules

**Files:**
- Create: `modules/hello/package.json`, `modules/hello/index.ts`, `modules/notes/package.json`, `modules/notes/index.ts`, `argus.config.example.json`
- Delete: `modules/.gitkeep`
- Test: `test/examples.test.ts`

**Interfaces:**
- Consumes: `ArgusModule`, `ArgusModules` from `'argus'`; `app.pg`, `app.redis`, `app.modules`.
- Produces:

```ts
// modules/hello/index.ts
export interface HelloApi { greet(name: string): string }                 // `${greeting}, ${name}`; greeting defaults to 'hello'
declare module 'argus' { interface ArgusModules { hello: HelloApi } }
// settings: { greeting?: string }
// GET /api/hello/        -> { message: greet('world') }
// GET /api/hello/echo    -> WebSocket: sends every message back, text as text, binary as binary

// modules/notes/index.ts — needs { modules: ['hello'], stores: ['postgres'] }
export interface NotesApi { add(text: string): Promise<{ id: number; text: string }>; list(): Promise<Array<{ id: number; text: string }>> }
declare module 'argus' { interface ArgusModules { notes: NotesApi } }
// POST /api/notes/       body { text: string } -> 201 { id, text }; a body without a non-empty string text -> 400 (Fastify schema)
// GET  /api/notes/       -> { notes: [{ id, text }, …] } oldest first, plus `count` (number) only when Redis is present
// GET  /api/notes/greet  -> { message: app.modules.hello.greet('notes') }
```

Both `package.json` files are `private`, `"type": "module"`, version `0.1.0`, npm names `argus-module-hello` and `argus-module-notes`. `notes` creates schema `notes` and table `notes.notes (id bigserial primary key, text text not null)` at start with `create … if not exists`. The Redis count is the key `notes:count`, incremented on every add. `argus.config.example.json` enables both stores at their default URLs and sets `modules.hello.settings.greeting` to `"hi"`.

- [ ] **Step 1: Write the failing tests** in `test/examples.test.ts`. Config: `testConfig({ modulesDir: path.resolve('modules'), … })`. Store tests first run `drop schema if exists notes cascade` and `del notes:count` through their own clients.

```ts
test('with the default config hello runs and notes is failed', async () => {
  const s = await status(app)
  assert.deepEqual(s.hello, ['running', undefined])
  assert.deepEqual(s.notes, ['failed', 'needs postgres, which is not enabled'])
  assert.deepEqual((await get(app, '/api/hello/')).json(), { message: 'hello, world' })
  const r = await get(app, '/api/notes/')
  assert.equal(r.statusCode, 503)
  assert.deepEqual(r.json(), { error: { kind: 'module_failed', message: 'notes: needs postgres, which is not enabled' } })
})
test('hello uses its greeting setting', async () => { /* settings { greeting: 'hi' } -> { message: 'hi, world' } */ })
test('hello echoes text and binary over a WebSocket', async () => {
  // listen on port 0; new WebSocket(url, ['argus', `argus-token.${TOKEN}`]); assert ws.protocol === 'argus'
  // send 'ping' -> receive the string 'ping'; send Uint8Array [0,255,7] -> receive an ArrayBuffer with the same bytes
})
test('a WebSocket with the token in the Authorization header also connects', async () => {
  // the built-in client cannot set headers: use http.request with headers Connection: Upgrade, Upgrade: websocket,
  // Sec-WebSocket-Version: 13, Sec-WebSocket-Key, Authorization: Bearer TOKEN; expect the 'upgrade' event with status 101
})
test('a WebSocket without the token is refused', async () => { /* 'error' event, never 'open' */ })
test('notes stores, lists, greets and counts', needStores, async () => {
  const a = await app.inject({ method: 'POST', url: '/api/notes/', headers: auth, payload: { text: 'one' } })
  assert.equal(a.statusCode, 201); assert.equal(a.json().text, 'one')
  await app.inject({ method: 'POST', url: '/api/notes/', headers: auth, payload: { text: 'two' } })
  const list = (await get(app, '/api/notes/')).json()
  assert.deepEqual(list.notes.map((n) => n.text), ['one', 'two']); assert.equal(list.count, 2)
  assert.deepEqual((await get(app, '/api/notes/greet')).json(), { message: 'hello, notes' })
  assert.equal((await app.inject({ method: 'POST', url: '/api/notes/', headers: auth, payload: { text: '' } })).statusCode, 400)
})
test('with Postgres only, notes works without the count', needStores, async () => { /* redis disabled: list has no `count` key */ })
test('notes survives a restart: the table is created only once', needStores, async () => { /* build, add, close, build again, list still has the note */ })
```

- [ ] **Step 2: Run** — expect FAIL: no modules.

- [ ] **Step 3: Implement both modules** as typed `ArgusModule`s, following the spec's section 6 example. Run `npm install` so the two workspaces are linked.

- [ ] **Step 4: Run** `npm test && npm run check` — expect PASS. Then change `hello.greet('notes')` to `hello.greet(42)` in `modules/notes/index.ts`, run `npm run check`, confirm it reports the wrong argument type, and undo the change.

- [ ] **Step 5: Commit** `feat: hello and notes example modules`.

---

### Task 8: Command line, signals and README

**Files:**
- Create: `src/main.ts`, `README.md`
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `readOrCreateToken`, `buildServer`, `StartError`.
- Produces: `node src/main.ts [serve] [--config <path>]` and `node src/main.ts token [--config <path>]`. Exit codes: 0 after a clean stop or after `token`; 1 for a refused start, a stop that overran or a second signal; 2 for a usage error.

- [ ] **Step 1: Write the failing tests** in `test/cli.test.ts`. Helper `run(args, configObject)` writes the config into a temp folder (with `stateDir` there, port 0 unless given, `modulesDir` from `makeModules`), spawns `process.execPath src/main.ts --config <file> …args` and collects stdout, stderr and the exit code. Helper `started(child)` resolves with the port once stdout has the JSON line whose `msg` is `listening`.

```ts
test('token prints the token and nothing else', async () => {
  const a = await run(['token'], {}); const b = await run(['token'], {})         // same state folder
  assert.match(a.stdout, /^[0-9a-f]{64}\n$/); assert.equal(a.stdout, b.stdout); assert.equal(a.code, 0)
})
test('serve starts, logs the token file but not the token, and stops cleanly on SIGTERM', async () => {
  // start; GET /healthz on the logged port -> 200; SIGTERM -> exit code 0
  // stdout has a line with msg 'listening' and fields host, port; a line naming <stateDir>/token; no line contains the token
  // stdout has one line per module with its state
})
test('SIGINT stops cleanly too', async () => { /* exit code 0 */ })
test('module onClose hooks run on SIGTERM', async () => { /* module writes a marker file in onClose; file exists after exit 0 */ })
test('a stop that overruns exits 1', async () => {
  // shutdownTimeoutMs 200; module with `app.addHook('onClose', () => new Promise(() => {}))`; SIGTERM -> exit code 1 within 2 s
})
test('a second signal exits 1 at once', async () => { /* shutdownTimeoutMs 10000, same hanging module; SIGTERM twice -> exit code 1 within 2 s */ })
test('refused starts print one line and exit 1', async () => {
  const cases: Array<[object, RegExp]> = [
    [{ lisen: 1 }, /^argus: unknown config key "lisen"\n$/],
    [{ postgres: { enabled: true, url: 'postgres://a:pw@127.0.0.1:1/x' } }, /^argus: postgres is enabled but cannot be reached at postgres:\/\/a:\*\*\*@127\.0\.0\.1:1\/x: .*\n$/],
  ]
  for (const [config, line] of cases) { const r = await run([], config); assert.equal(r.code, 1); assert.match(r.stderr, line) }
})
test('a port already in use is one line, exit 1', async () => {
  // occupy a port with net.createServer on 127.0.0.1; run with that port
  // stderr matches /^argus: cannot listen on 127\.0\.0\.1:\d+: address already in use\n$/; code 1
})
test('usage errors exit 2', async () => { /* ['bogus'] and ['--config'] (no value): stderr starts with 'usage: ', code 2 */ })
test('a host beyond loopback is warned about', async () => { /* listen.host '0.0.0.0': a level-40 line containing 'not a loopback address' */ })
```

- [ ] **Step 2: Run** — expect FAIL: `src/main.ts` not found.

- [ ] **Step 3: Implement `src/main.ts`.** Order: parse arguments; `loadConfig({ path, cwd, env })`; `readOrCreateToken`; for `token`, print it and exit 0. For serve: `buildServer` with `logger: { level: process.env.ARGUS_LOG ?? 'info' }`; log the token file, a warning when the host is not loopback (`127.0.0.0/8`, `::1`, `localhost`), and each module's name and state (failed ones at error level with the reason); `listen`; log `listening` with `host` and `port`. A `StartError`, or a listen error (`EADDRINUSE` → `cannot listen on <host>:<port>: address already in use`), prints `argus: <message>` to stderr and exits 1; any other error prints its stack and exits 1. SIGINT and SIGTERM: first signal races `app.close()` against `shutdownTimeoutMs`, exit 0 when close wins, else 1; a second signal exits 1 at once. Signal handlers are installed before `buildServer`, so a signal during start exits 1.

- [ ] **Step 4: Run** `npm test && npm run check` — expect PASS.

- [ ] **Step 5: Write `README.md`.** Sections, each short and with commands that were run: what ArgusJS is (two sentences); requirements (Node 26, Docker only for the stores); start (`npm install`, `npm start`, `npm run token`, a `curl` with the token to `/core/status`); the config file (the spec's example and the rule for unknown keys); the stores (`docker compose up -d --wait`, enabling them, what happens when one is unreachable); access (the header, the WebSocket subprotocol rule with a browser example `new WebSocket(url, ['argus', 'argus-token.' + token])`); writing a module (the folder, the `package.json` with the `argus` field, a complete `index.ts`, the three additions, the store conventions (a Postgres schema named after the module, Redis keys under `<name>:`), add-and-restart steps); what a failed module looks like in `/core/status`; known limits (the spec's section 10).

- [ ] **Step 6: Final check.** With the Docker stores running: `npm test` reports no failures and no skipped tests; `npm run check` passes. Then by hand: `npm start`, and with the token `curl http://127.0.0.1:7700/core/status` lists `hello` running and `notes` failed with `needs postgres, which is not enabled`; `cp argus.config.example.json argus.config.json`, restart, and both are running; delete `argus.config.json`.

- [ ] **Step 7: Commit** `feat: command line, shutdown and README`.
