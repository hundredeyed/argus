# ArgusJS core: design

Date: 2026-11-22. Status: approved by the owner on 2026-11-22.

Lines marked **(decided)** are the owner's decisions. Lines marked **(call)** are the
designer's choices, open to correction. Everything else is description.

## 1. Intent

ArgusJS is a Node.js server whose features all come from modules that sit in a `modules/`
folder. The core is a Fastify server, a module loader, optional Postgres and Redis, and one
access check. Everything else is a module.

Why:

- The owner wants to rebuild the features of terminum (a browser IDE where coding agents
  take tasks from a board to a commit) with their own vision, as separable parts.
- A module must be plain source its user can read before running it. Compiled modules cost
  users' trust. **(decided)**
- Node.js is quicker for the owner's team to prototype in. **(decided)**

ArgusJS is designed from scratch. The Rust project `../Argus` is not a reference for it.
**(decided)**

This document covers only the core and its example modules. The order of the projects
**(decided)**:

1. The core, with example modules (this document).
2. A terminals module on herdr-core, for agent sessions.
3. An hvm workspaces module.
4. Dispatcher and kanban modules.

## 2. Goals, non-goals, anti-goals

### Goals

- A server that starts with nothing but Node: no config file, no database, no modules.
- Modules are folders under `modules/`, found and started when the server starts.
  **(decided)**
- A module extends the Fastify server with routes, and modules reach each other through
  plain function calls inside the process. **(decided)**
- A module is an ordinary Fastify plugin; the core adds as few concepts as it can. **(call)**
- Postgres and Redis run in Docker and are optional. **(decided)**
- A module that needs a store that is not enabled fails to load. There is no fallback
  storage. **(decided)**
- A failed module never stops the server or the other modules. **(call)**
- One operator: the server listens on loopback and every request carries one secret token.
  **(decided)**
- TypeScript, run directly by Node, with no build step. **(decided)**
- Two example modules and a test suite that prove every mechanism. **(decided: example
  module; call: two of them)**

### Non-goals

- The terminals, hvm, kanban and dispatcher modules.
- Any user interface. The core is an API. **(call)**
- User accounts, sessions, permissions.
- Loading, unloading or reloading a module while the server runs. A change takes a restart.
  A restart is cheap by design: terminals will live in the `hc` daemon and workspaces in
  `hvmd`, so they outlive it.
- Installing modules as npm packages from a registry. A module folder is a valid npm
  package, so this stays possible later.
- Sandboxing. A module is trusted code with the server's full privileges.
- An event bus in the core. A module that has events offers subscribe functions in its own
  API.
- A migration tool for module tables. Decide it when kanban is designed.
- Optional ("nice to have") dependencies between modules.
- Browser frontends on another origin (CORS).
- Platforms other than Linux.

### Anti-goals

These would make ArgusJS a failure even if it works:

- Code running that is not the source file the user can read (a compiled or bundled copy).
- A server that refuses to start because Postgres or Redis is absent while not enabled.
- One broken module taking the server or other modules down.
- Any route but the health check answering without the token.
- Feature or project-specific behavior in the core.
- A module author needing to learn more than Fastify plus the three additions in section 6.

## 3. Constraints

- Node.js 26 or later, on Linux. This machine has 26.13.1 under nvm
  (`~/.nvm/versions/node/v26.13.1/bin`); `node` is not on PATH in a non-interactive shell.
- Node runs `.ts` files by removing the types. So only erasable TypeScript is allowed (no
  enums, namespaces or parameter properties), imports name the file with its `.ts`
  extension, and type errors never stop a start. Node refuses to do this for files under
  `node_modules`, so modules are imported by their real path under `modules/`.
- ES modules only (`"type": "module"`).
- Fastify 5.
- Docker with Compose for the stores.
- The `fastify-best-practices` skill by Fastify's author is installed in
  `.claude/skills/` at the owner's request. **(decided)** The builder follows it where this
  document is silent.
- A crash in a module (an uncaught exception outside a request, an exit) ends the server:
  modules share one process.

## 4. Approaches

Each choice below was laid out to the owner, who picked.

**How a user adds a module.**

1. A `modules/` folder scanned at start: readable in place, simplest to prototype. **Picked.**
2. npm packages listed in a config: versioning for free, but source buried in
   `node_modules` and slower to iterate.
3. Load and unload at runtime: Node cannot unload code, so each module would need its own
   worker or process, and calls between modules become heavy.

**A store is missing.**

1. The module that needs it fails to load; modules get the real Postgres and Redis clients.
   **Picked.**
2. A common storage interface with a memory or file fallback: everything starts, but no
   module gets real SQL.

**What a module is.** The owner asked whether Fastify's own plugin system could carry this.

1. A pure Fastify plugin wrapped in `fastify-plugin`, with its `dependencies` metadata.
   Fastify only checks dependencies and refuses to start when one is absent; sharing with
   siblings means leaving the private scope, which drops the URL prefix and lets a module's
   hooks apply to every route.
2. An ordinary Fastify plugin in its own scope, plus a thin loader that reads the folder,
   fails what cannot run, orders the rest and publishes each module's functions.
   **Proposed by the designer and not objected to. (call)**
3. A dependency-injection container (`@fastify/awilix`): a second system to learn, for what
   decorators already do.

**What goes in first.**

1. The core with example modules; terminals designed right after. **Picked.**
2. The core and the terminals module together: shaped by a real module, but much later.

**Who may reach the server.**

1. One operator, loopback, one token. **Picked.**
2. Accounts in the core: needs storage, which fights "starts without stores".
3. No check in the core: a server without the auth module is an open remote shell.

**Language.**

1. Plain JavaScript: simplest, but calls between modules are unchecked.
2. TypeScript run directly by Node: the file read is the file run, and calls between
   modules are type-checked in the editor. **Picked.**
3. TypeScript compiled to `dist/`: what runs is generated code, against the trust reason.

## 5. The server

Everything in this section is **(call)** unless marked.

### Starting

`node src/main.ts` (also `npm start`) starts the server. `node src/main.ts token` prints the
token, creating it if needed, and exits. `--config <path>` or `$ARGUS_CONFIG` names the
config file.

Start order: read config; create or read the token; build the Fastify server; connect the
enabled stores; load modules; listen. Nothing listens before every module has either
started or failed.

### Config

One JSON file, `argus.config.json` in the working folder by default. The file and every key
are optional. A missing file means all defaults. An unknown top-level key, or a value of the
wrong type, stops the start with a message naming it.

```json
{
  "listen": { "host": "127.0.0.1", "port": 7700 },
  "stateDir": "/home/me/.local/state/argusjs",
  "modulesDir": "./modules",
  "moduleTimeoutMs": 10000,
  "shutdownTimeoutMs": 10000,
  "postgres": { "enabled": false, "url": "postgres://argus:argus@127.0.0.1:55432/argus" },
  "redis": { "enabled": false, "url": "redis://127.0.0.1:56379" },
  "modules": {
    "hello": { "enabled": true, "settings": { "greeting": "hi" } }
  }
}
```

The values shown are the defaults, except `modules`, which is empty by default. `stateDir`
defaults to `$XDG_STATE_HOME/argusjs`, else `~/.local/state/argusjs`. Relative paths resolve
against the config file's folder, or the working folder when there is no file. An entry
under `modules` for a module that is not in the folder is logged as a warning.

A `host` that is not a loopback address is allowed, with a warning in the log: the token
then travels as plain HTTP.

### Access

- The token is 32 random bytes, written once to `<stateDir>/token` with mode 0600. The log
  names the file, never the token.
- Every request needs `Authorization: Bearer <token>`, compared in constant time. The only
  exception is `GET /healthz`, which answers `{"status":"ok"}`.
- A browser cannot set that header on a WebSocket. So a WebSocket upgrade may instead carry
  the token as one entry of `Sec-WebSocket-Protocol`, written `argus-token.<token>`. The
  server never selects that entry: it selects the first other protocol the client offered.
  The client must therefore offer a second protocol, such as `argus`; an upgrade that
  offers only the token entry is refused. (Found while planning: a client left without a
  selected protocol hangs the server's shutdown.)
- The check is one `onRequest` hook on the root server, in one file, so an accounts module
  can replace it later without touching other modules.
- A refused request gets status 401.

### The core's own routes

- `GET /healthz`: open, for probes.
- `GET /core/status`: the server's version, which stores are enabled, and every module
  found: `name`, `folder`, `version`, `state` (`running`, `failed` or `disabled`), `error`
  (the reason, for a failed one) and its `needs`.

Modules live under `/api/<name>/`. Every refusal by the core itself has one JSON shape:

```json
{ "error": { "kind": "module_failed", "message": "notes: needs postgres, which is not enabled" } }
```

`kind` is `unauthorized` (401), `not_found` (404), `module_failed` or `module_disabled`
(503, for any path under a failed or disabled module's prefix). A fifth kind, `bad_request`
(400), was added during the build for a malformed URL (section 11).

This error format was later replaced by Fastify's own (section 12).

### Stores

- `docker-compose.yml` runs Postgres on `127.0.0.1:55432` and Redis on `127.0.0.1:56379`,
  each with a volume and a health check.
- A store is used only when `enabled` is true in the config. **(decided: enabling is the
  operator's choice)**
- Postgres comes from `@fastify/postgres` as `app.pg`; Redis from `@fastify/redis` as
  `app.redis`. Both are registered on the root server before any module, so every module
  sees them.
- An enabled store that cannot be reached at start stops the start, non-zero, with a
  message naming the store. The core checks each with one round trip.
- A store lost after start is not handled by the core: calls fail as the client reports
  them and the clients reconnect on their own.
- By convention, not enforced: a module keeps its tables in a Postgres schema named after
  itself (`-` becomes `_`) and its Redis keys under `<name>:`.

### WebSockets

The core registers `@fastify/websocket` on the root server, so any module can declare a
WebSocket route. Text and binary messages pass both ways.

### Logging

Fastify's logger: JSON lines on stdout. Lines from a module carry the module's name where
Fastify allows it (builder's choice how).

### Stopping

SIGINT or SIGTERM closes the server: it stops accepting, runs every `onClose` hook, modules
before stores, and exits 0. If that takes longer than `shutdownTimeoutMs`, or a second
signal arrives, it exits 1 at once.

## 6. Modules

### What a module is

A folder under `modules/` with a `package.json` and an entry file.

```
modules/
  notes/
    package.json
    index.ts
```

`package.json`:

```json
{
  "name": "argus-module-notes",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "dependencies": {},
  "argus": {
    "name": "notes",
    "needs": { "modules": ["hello"], "stores": ["postgres"] }
  }
}
```

`index.ts`:

```ts
import type { ArgusModule } from 'argus'

export interface NotesApi {
  add(text: string): Promise<number>
}

declare module 'argus' {
  interface ArgusModules { notes: NotesApi }
}

const notes: ArgusModule<NotesApi> = async (app, settings) => {
  const { hello } = app.modules                      // other modules' functions

  app.get('/', async () => list(app.pg))             // served at /api/notes/
  app.addHook('onClose', async () => { /* stop timers */ })

  return { add: (text) => add(app.pg, text) }        // becomes app.modules.notes
}

export default notes
```

The exact types are the builder's; the shape above is the intent.

- The module's name is `argus.name`: `[a-z][a-z0-9-]*`, unique. It is the URL prefix
  (`/api/<name>/`) and the key in `app.modules`. The folder's name and the npm `name` do
  not matter.
- `version` is the `package.json` version, shown in the status.
- `argus.needs.modules` lists the modules it calls; `argus.needs.stores` lists `postgres`
  and/or `redis`. Both are optional.
- The entry is `index.ts`, or `index.js` when there is no `index.ts`. Its default export is
  an async function `(app, settings)`: an ordinary Fastify plugin. `settings` is the
  module's `settings` object from the config, `{}` when absent.
- A subfolder with no `package.json`, or one without an `argus` field, is not a module: it
  is skipped with a warning. Folders starting with `.` and `node_modules` are skipped
  silently.

Each module folder is an npm workspace (`"workspaces": ["modules/*"]` in the root
`package.json`), so a module declares its own npm dependencies. Adding a module is: copy
the folder in, run `npm install`, restart.

### The three additions to Fastify

A module author who knows Fastify learns only these:

1. **The manifest**: the `argus` field in `package.json`.
2. **The return value**: the object the plugin function returns is the module's public API.
   Returning nothing means it has none. Anything else fails the module.
3. **`app.modules`**: the public APIs of the modules it declared in `needs.modules`, and
   only those. A module it did not declare is absent, even if it is running, so the
   declared needs are always the real ones and the start order is always right.

Everything else is Fastify: routes, hooks, schemas, `app.pg`, `app.redis`, `app.log`,
`onClose`.

A store that is only nice to have is not declared; the module checks
`app.hasDecorator('pg')` or `app.hasDecorator('redis')` itself.

### What the core does with a module

Each module is registered in its own Fastify scope with the prefix `/api/<name>`. So its
routes, hooks and decorators are private: a hook one module adds never runs for another
module's routes, and a decorator one module adds is not visible to another.

### Types

The core offers types only, under the name `argus`, resolved through `paths` in the root
`tsconfig.json`. A module imports them with `import type`, which Node removes, so a module
never loads core code at runtime. Each module adds its API to the `ArgusModules` interface,
as above. One root `tsconfig.json` covers `src/` and `modules/`, and `npm run check` runs
`tsc --noEmit` over both. Known gap: the types show every module's API on `app.modules`,
while at runtime only the declared ones are there.

### Loading

1. **Find.** Read the `package.json` of every subfolder of `modulesDir`. No module code runs
   yet.
2. **Decide**, before importing anything:
   - a manifest that is invalid (bad name, unknown store, wrong types) fails;
   - two modules with one name both fail;
   - a module with `enabled: false` in the config is `disabled`;
   - a module that needs a store that is not enabled fails: `needs postgres, which is not
     enabled`; **(decided)**
   - a module that needs a module that is missing, disabled or failed fails, naming it;
   - modules in a dependency cycle all fail, naming the cycle.
3. **Order.** Every module starts after the modules it needs; among equals, by name.
4. **Start**, one module at a time: import the entry, register it, wait for it. A module
   fails when the import throws, the default export is not a function, the function throws
   or rejects, it does not finish within `moduleTimeoutMs`, or it returns something that is
   neither an object nor nothing. Modules that need a failed module then fail without being
   imported.

A disabled module's code is never imported. A failed module is logged as an error with its
reason and listed in `/core/status`; the server goes on.

### A failed module

- None of its routes answer: every path under `/api/<name>/` gets 503 `module_failed` with
  the reason, including routes it registered before failing.
- It is absent from `app.modules`.
- `onClose` hooks it registered before failing still run at shutdown, so it can clean up.
- Known limit: code it already started (a timer, a connection, a function that timed out
  and is still running) cannot be stopped by the core.

## 7. Example modules and proof

Two modules ship in `modules/`.

- **`hello`** needs nothing. `GET /api/hello/` answers a greeting, using its `greeting`
  setting. `GET /api/hello/echo` is a WebSocket that echoes text and binary messages. Its
  API is `{ greet(name) }`.
- **`notes`** needs the module `hello` and the store `postgres`. It creates its table in the
  schema `notes` at start (`create … if not exists`). `POST /api/notes/` adds a note,
  `GET /api/notes/` lists them, and one route answers with `app.modules.hello.greet(…)`.
  When Redis is present it also counts added notes there, and reports the count; without
  Redis it leaves the count out.

With the default config both stores are off, so `hello` runs and `notes` is listed as failed
with `needs postgres, which is not enabled`. `argus.config.example.json` enables both.

The tests use Node's own test runner. HTTP tests call the server without listening
(`app.inject`); WebSocket tests listen on a free port and use Node's built-in WebSocket
client. Failure cases use small fixture module folders under `test/`, loaded through
`modulesDir`. Tests that need the stores run against the Docker stores; when those are not
running, these tests are reported as skipped, never as passed.

What the suite must prove:

1. The server starts with no config file, no stores and an empty modules folder.
2. `/healthz` is open; every other path, including an unknown one and a WebSocket upgrade,
   is refused without the token and served with it, by header and by subprotocol.
3. `hello`'s routes answer under `/api/hello/`; its WebSocket echoes a binary message.
4. Without Postgres, `notes` is failed with its reason in `/core/status`, `/api/notes/`
   answers 503, and `hello` still works.
5. With both stores, `notes` stores and lists notes, calls `hello`, and counts in Redis.
   With Postgres only, it works without the count.
6. An enabled store that is unreachable stops the start, non-zero, naming the store.
7. Each failure in "Loading" produces a failed module with a clear reason and a running
   server: a bad manifest, a duplicate name, an import that throws, a default export that
   is not a function, a function that throws, one that never finishes, a wrong return
   value, a missing need, a cycle.
8. A module that needs a failed module fails without its code being imported.
9. A failed module's routes answer 503, even ones it registered before failing.
10. Modules start after their needs, whatever their folder names.
11. A hook added by one module does not run for another's routes, and a decorator added by
    one is not visible to another.
12. A module sees in `app.modules` exactly the modules it declared.
13. A disabled module's code is not imported.
14. `settings` from the config reach the module.
15. A module written as `index.js` loads like one written as `index.ts`.
16. On SIGTERM the modules' `onClose` hooks run, then the stores close, and the exit code
    is 0; a shutdown that overruns exits 1.

The README covers: starting, the token, the config, the stores, and writing a module.

## 8. What the terminals module will ask of the core

Written down so the core is not built in a way that blocks it. None of it is built now
beyond what the sections above already give.

- WebSocket routes carrying binary both ways, with access to the raw socket so the module
  can apply its own flow control.
- A long-lived connection to a daemon (a Unix socket to `hc`), opened at start, closed in
  `onClose`, reconnected by the module itself.
- Its own settings (the socket path).
- An API other modules call (`app.modules.terminals.run(…)`), including functions that hand
  out events. API objects may therefore hold any JavaScript value: functions, emitters,
  async iterators.
- Token access for a browser's WebSocket (the subprotocol rule in section 5).
- Per-route body limits for uploads (Fastify's own route option).

## 9. Left to the builder

- File layout under `src/`, and the exact TypeScript types.
- How a failing module is contained inside one Fastify instance. Fastify treats an error in
  a plugin as a failed start, so the loader must catch it. The intended mechanism: the
  loader wraps each module's function, catches what it throws, races it against the
  timeout, and a root `onRequest` hook answers 503 for failed modules' prefixes. A plugin a
  module registers inside itself and does not await can fail later; the tests in section 7
  decide whether the mechanism is good enough. If a single pass cannot contain every case,
  say so before choosing another mechanism.
- How `app.modules` is limited to the declared needs (for example a decorator on each
  module's scope).
- How module log lines get the module's name.
- The `tsconfig.json` options (they must include erasable-syntax-only and no emit).
- The npm scripts beyond `start`, `token`, `test` and `check`.

## 10. Known limits

- A crash in any module ends the server.
- A module is as privileged as the server.
- Staying out of another module's Postgres schema and Redis keys is a convention.
- Type errors do not stop a start; they show in the editor and in `npm run check`.
- A module that failed after starting work may leave that work running until the server
  stops.
- A module route with an invalid JSON schema stops the start. Fastify compiles schemas after
  all modules have loaded, outside the module's scope, so the loader cannot contain it. The
  start is refused with one line naming the module and the route; the operator fixes the
  module or disables it in the config.
- A module that fails late, in an `onReady` hook, was already running when the modules that
  need it started. They keep running with its API while its own routes answer 503.
- One operator, one token, no accounts. Linux only.

## 11. Changes made during the build (2026-11-23)

Decided by the designer while the plan was executed, each after a review finding. They
are **(call)**s, open to correction. Where they differ from the sections above, this
section is what was built.

- **Access.** Only `GET /healthz` is open; other methods on `/healthz` need the token.
- **Stores.** A start error never prints a store URL. An unreachable store is named by host
  and port: `<store> is enabled but cannot be reached at <host>:<port>: <reason>`. A URL
  that cannot be parsed, or that has a raw `@` outside the user and password part, is
  refused with a hint to percent-encode the password. Masking a printed URL leaked the
  password in three different ways, so the URL is not printed at all.
- **A store lost after start** is logged at error level and does not end the process. The
  official Postgres plugin sets no error listener on its pool; the core adds one.
- **What the loader contains**, beyond the list in section 6: a plugin the module registers
  inside itself that fails or never finishes, and an `onReady` hook that throws, rejects
  or never finishes. `moduleTimeoutMs` bounds inner plugins too; they time out after about
  `moduleTimeoutMs` plus one second.
- **A failed module's routes** are guarded twice: a hook on the module's own scope, and the
  root guard for paths that match no route. A `#` in the URL bypassed the root guard alone.
- **Broken folders.** A folder whose `package.json` is not valid JSON, or has no valid
  `argus.name`, is listed under its folder name as failed. It claims no module name and no
  URL prefix, so it cannot knock out or shadow a real module of that name.
- **Config.** A file named by `--config` or `ARGUS_CONFIG` that does not exist is refused.
  Unknown keys are refused inside `listen`, `postgres`, `redis` and each
  `modules.<name>` too.
- **Request bodies** follow plain Fastify behaviour, including type coercion.
- **Access, upgrades.** The `/healthz` exemption covers only a plain `GET`. A WebSocket
  upgrade to `/healthz` needs the token like any other request.
- **Stopping with WebSockets open.** At a stop each WebSocket client gets a close frame and
  one second to answer; clients still open are then cut. Without this a silent peer kept
  the stop waiting until it timed out, and the modules' `onClose` hooks never ran.
  Requests still in flight are cut at a stop.
- **Signals.** The same signal again within one second of the first is ignored: under
  `npm start` some shells deliver Ctrl-C twice. After that second, or with a different
  signal, a second signal exits 1 at once, as section 5 says. A signal during the start
  prints one line and exits 1. A supervisor must run `node src/main.ts` directly, because a
  signal sent to `npm` is not reliably passed on.
- **SIGHUP is not handled.** Closing the terminal kills the server without a clean stop, so
  the modules' `onClose` hooks do not run. Handling it was tried and reverted: the log's
  final write to the dead terminal left the process stuck.
- **Operator errors are one line.** A state folder or token file that cannot be created or
  read, a modules folder that is not a folder, and an invalid `ARGUS_LOG` level each stop
  the start with one `argus:` line. A modules folder that does not exist is a warning. The
  start logs the config file in use and the modules folder.
- **The command line** also accepts `serve` as the explicit start command, reads the log
  level from `ARGUS_LOG` (default `info`), and exits 2 for a usage error.
- **A module's default export** must be an async function `(app, settings)`. A
  callback-style plugin `(app, opts, done)` is refused with a reason.
- **The token file is checked.** An existing token file must hold a valid token and must
  not be readable by other users; otherwise the start is refused with one line (for
  permissions: `chmod 600`). A file the server has just created goes through the same
  check; on a filesystem that cannot keep it private the start is refused and the file is
  removed.
- **The subprotocol token counts only on a real WebSocket upgrade.** A plain request that
  merely sends an `Upgrade` header cannot authenticate with it.
- **A fifth refusal kind, `bad_request` (400),** answers a malformed URL from a caller with
  a valid token. The token check comes first for every error Fastify raises before
  routing, so a caller without the token always gets 401 and learns nothing about routes.
- **The core owns the Redis client.** It creates and connects it with a time limit and
  hands it to `@fastify/redis`, because the plugin hung when Redis vanished between the
  check and registration. The core closes it at a stop, after the modules' `onClose` hooks.
- **Each module is logged once at start**: running and disabled ones at info, failed ones
  at error with the reason. A module that fails later gets one more error line.
- **The example modules.** `notes` creates its schema and table in one transaction under
  an advisory lock, so two servers starting at once on a fresh database do not collide.
  `hello` refuses a `greeting` setting that is not a string.

## 12. Changes after the review against the Fastify best-practices skill (2026-11-23)

The whole codebase was compared, rule file by rule file, with the `fastify-best-practices`
skill the owner installed. These changes followed; they override earlier sections.

- **Schemas are TypeBox, for requests and for answers.** The core's two routes and every
  route of the example modules declare a response schema, and `notes` its request body,
  as TypeBox definitions through `@fastify/type-provider-typebox`. The types come from the
  schemas. `/core/status` therefore sends each module's `error`, when it has one, last. The core
  provides the package and types the `app` each module receives with the TypeBox provider,
  so a module only imports `Type`; it neither lists the package nor calls
  `withTypeProvider`. A modules folder outside the repository must install the package
  itself.
- **Errors use Fastify's own shape.** The core's error format of section 5
  (`{"error":{"kind","message"}}`, with the kinds listed there and in section 11) is
  gone. Every error answer is `{ statusCode, code, error, message }` as Fastify writes it.
  The core's refusals carry the codes `ARGUS_UNAUTHORIZED` (401), `ARGUS_MODULE_FAILED`
  and `ARGUS_MODULE_DISABLED` (503). A malformed URL, a route parameter that is too long,
  a body that fails its schema and an unknown path get Fastify's own answers. The custom
  not-found handler is removed. Keeping the core's own format had needed bodies sent
  already serialized and a guard on modules' `onSend` hooks; with Fastify's format none of
  that is needed.
- **A server fault does not tell the caller what went wrong.** The root error handler
  hands every error back to Fastify, except that a 5xx is answered with the message
  `internal error`; the error is logged with the request's id. A module may set its own
  error handler on its scope.
- **Known limit: a module's `onSend` hook that throws** replaces the answers on that
  module's routes, the core's 401 included, with Fastify's error answer carrying the
  hook's message.
- **The logger redacts the token's headers** (`authorization`, `sec-websocket-protocol`),
  so the token stays out of the log even if a logger option adds headers to it. A
  caller's own redaction is kept.
- **Log lines carry their values as fields**, with constant messages: `store error` with
  `store` and `reason`; `module running`, `module disabled` and `module failed` with
  `module`; the warnings of the module scan with `folder` or `modulesDir`; the config file
  and token file lines with `config`, `modulesDir` and `file`.
- **The Postgres pool gives up on a connection after 5 seconds.** Without the limit, a
  query waited without end when Postgres stopped answering or the pool was in use.

Where the code departs from the skill by decision: the JSON config file (the skill says
environment variables through `env-schema`), the core's own token check (the skill says
`@fastify/bearer-auth`), the core's own signal handling (the skill says
`close-with-grace`), the module loader (the skill says `@fastify/autoload`), tests run one
file at a time, and no CORS, security headers, rate limit or load shedding while the server
is for one operator on loopback.

## 13. Simplifications (2026-11-23)

The code was read again with one question: does Fastify, Node or a maintained package
already do this? These changes followed; they override earlier sections.

- **The core no longer parses URLs.** The access hook asks the router which route the
  request matched to recognise `/healthz`. A module that is not running answers 503 on its prefix
  through not-found handlers on that prefix, so Fastify's router does the matching. One
  difference: for a module that fails late, in an `onReady` hook, paths that match none of
  its routes answer 404; its routes answer 503 as before.
- **A module's invalid route schema is reported by Fastify's own error**, which names the
  route. The core no longer rewrites it into one line.
- **A cycle of needs is reported without its path.** Every module in a cycle, or needing
  one that is, fails with `is in a cycle of needs, or needs a module that is`. The code that
  found and printed the shortest cycle is gone.
- **The token file code is the plain case only.** It creates the file with mode 0600 when
  there is none and refuses one with invalid content or readable by other users. The
  special handling of filesystems without Unix permissions and of a failing close is gone:
  on such a filesystem the start is refused with the ordinary "can be read by other users"
  message.
- **Only async `onReady` hooks are contained.** A hook in the callback style is passed to
  Fastify as it is; if it fails, the start stops.
- **Stopping is done by `close-with-grace`.** It replaces the hand-written signal handling.
  Only SIGINT and SIGTERM are handled; every other signal keeps Node's default action.
  New: once the server is built, an uncaught exception or an unhandled rejection stops it
  cleanly before the process exits with code 1. Gone: the rule that the same signal within 1 s is
  ignored, and the one-line message for a signal during the start (the process now ends as
  signals end it). SIGHUP is still not handled.
- **One timeout helper** (`src/timeout.ts`) replaces three hand-written races, and the
  WebSocket close step is shorter.
- **The config file and a module's manifest are described by TypeBox schemas** and checked
  by Ajv, the validator Fastify uses. The hand-written checks are gone. The messages are
  now Ajv's, with the place named: `"listen.port" must be <= 65535`,
  `"argus.name" must match pattern "^[a-z][a-z0-9-]*$"`. An unknown config key is still
  `unknown config key "lisen"`.
- **Kept after trying to remove it:** the handler for requests the router refuses. Without
  it, a WebSocket upgrade to a malformed URL kept the server from closing.
