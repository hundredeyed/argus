# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Argus is two things: **the Argus server** (this repository's core, `src/`, plus its modules) and **argus**, its command line (`cli/`). Keep the two apart in names and text: "the server" is the Argus server, `argus` is the CLI. The Argus server is a Node.js server whose features all come from module folders under `modules/`. The core (`src/`) is a Fastify 5 server, a module loader, optional Postgres and Redis, and one access token. The core keeps two modules of its own, the examples `hello` and `notes`; the others live in repositories of their own (`hundredeyed/argus-<module>`: terminals, files, journal, workspaces) and are cloned into `modules/` with `argus install`. Planned ones (kanban, dispatcher) will be repositories too; the core must stay free of feature code.

The design, with the reasons behind it, is `docs/superpowers/specs/2026-11-22-argusjs-core-design.md`. What a module must be is `docs/module-contract.md`, the one normative description of the module contract; the spec's section 6 is its history. The spec's sections 11 to 13 list what was changed during the build, after the review against the Fastify skill, and in the simplifications; they override earlier sections where they differ. The spec and `docs/superpowers/plans/` keep the old name ArgusJS: they are history. `README.md` introduces the project. Keep the operator and module author manual in `docs/manual.md` in sync with the code.

## Commands

Node 26 runs the `.ts` files directly; there is no build step and no `dist/`.

```sh
npm install                 # also links the workspaces (modules/hello, modules/notes, cli) and makes ~/.config/argus/config.json if absent
npm start                   # node src/main.ts — serve on 127.0.0.1:7700
npm run token               # print the access token (created on first use)
node cli/src/main.ts <cmd>  # argus from the repository (npx argus works too; `cd cli && npm link` puts it on PATH)
#   start | stop | restart | logs [-f]   the server in the background; serve: in this terminal
#   status | modules | enable | disable  what runs, what the next start runs, module switches
#   skill [<module> | all]               the instructions for AI agents; check [<module>]: the module contract
#   settings | token | version (-v)      argus's settings, the access token, the versions of argus and the server
npm test                    # whole suite; clears test/.tmp first
npm run check               # tsc --noEmit over src/, modules/, cli/ and test/
npm run verify              # every static check: fmt:check, lint, check, knip
npm run fmt                 # format with Oxfmt
npm run lint                # Oxlint with type information; a warning fails it
npm run lint:fix            # the same, fixing what it can
node --test test/loader.test.ts                              # one test file
node --test --test-name-pattern="a module sees" test/loader.test.ts   # one test
docker compose up -d --wait # Postgres on 127.0.0.1:55432, Redis on 127.0.0.1:56379
```

- `npm install` also installs the pre-commit hook. The hook runs the tools from `node_modules/.bin`, which need `node` on PATH: a shell without it refuses the commit. Fix the PATH; do not pass `--no-verify`.
- Type errors never stop a start or a test run. Run `npm run verify` (which includes `npm run check`) as well as `npm test`.
- Tests that need the stores are skipped, with a reason, when the Docker stores are not running. A run meant to prove something must show 0 skipped, so start the stores first.
- The suite runs with `--test-concurrency=1`: store tests share one database and CLI tests spawn real servers.
- A manual run (of the server or of `argus`) should use its own config (`--config <file>` or `ARGUS_CONFIG`) with a temp `stateDir` and a free port, so it does not touch `~/.config/argus`, `~/.local/state/argus-server` or port 7700, where the operator's own server may be running.

## Language rules

- Erasable TypeScript only (`erasableSyntaxOnly`): no enums, namespaces or parameter properties.
- ES modules only. Imports of local files name the `.ts` extension.
- Node strips types only outside `node_modules`, so module entries are imported by their real path under the modules folder.

## Code style

`npm run verify` runs four tools: Oxfmt (`.oxfmtrc.json`), Oxlint with type information (`.oxlintrc.json`), `tsc`, and knip (`knip.jsonc`). They are enforced in three places:

- **On commit**: lefthook (`lefthook.yml`) runs `oxlint --fix`, then `oxfmt`, over the staged files and stages what they fix. A finding it cannot fix refuses the commit. The type check, knip and the tests do not run here.
- **In CI** (`.github/workflows/ci.yml`, on pushes to `main` and on pull requests): `npm run verify`, then the suite against the Docker stores. The job fails if any test was skipped.
- **On every file Claude edits**: a `PostToolUse` hook (`.claude/settings.json`, `.claude/hooks/format-lint.mjs`) fixes and formats the file after each Edit or Write and returns the findings that are left. So a file may differ from what was just written: read it again before editing the same lines. A finding reported in the middle of a change (an import not used yet) is expected; the file must be clean when the change is done.

Why these tools: TypeScript 7 ships no compiler API, so typescript-eslint cannot load. Oxlint's type-aware backend (`oxlint-tsgolint`) embeds the TypeScript 7.0 compiler itself. Do not add ESLint. `typescript` is held to `~7.0` to match it, and the tools are pinned to exact versions: Oxfmt is 0.x and the type-aware rules are outside semver, so an upgrade is a deliberate change that may reformat files or raise new findings.

The lint rules are typescript-eslint's `strict-type-checked` and `stylistic-type-checked` sets under their Oxlint names, plus Oxlint's `correctness` and `suspicious` categories. The departures are deliberate; do not "restore" them:

- `require-await` and `consistent-return` are off: Fastify handlers and the module contract are async whether or not they await, and a hook returns the reply only on its short-circuit path.
- `import/no-named-as-default-member` is off: `pg` is CommonJS, so `pg.Client` on the default import is the form that works.
- A template string may hold a number. Anything else that is not a string is narrowed or passed through `String()`.
- `test()` and `describe()` from `node:test` need not be awaited.
- In `test/` only: the `no-unsafe-*` rules, `no-explicit-any`, `no-empty-function` and `no-underscore-dangle` are off. This override should not grow.

Working with the checks:

- Fix a finding in the code. Do not relax a rule in `.oxlintrc.json` to make it pass.
- Where a rule is wrong for one line, use `// oxlint-disable-next-line <rule>` and give the reason, after `--` or in a comment on the line above. The reason is required.
- `noUncheckedIndexedAccess` is on: an index read or a regex group is `T | undefined`. Narrow it (destructure and check, `for…of`, `Map.get` and a check); a `!` assertion is a lint error.
- Read caught errors with `codeOf` and `messageOf` from `src/errors.ts` instead of casting them.
- `src/loader.ts` keeps a few casts where untyped module code enters, each with its reason. They are the boundary; do not copy the pattern elsewhere.
- `oxlint --fix` deletes empty imports. The three `import type {}` lines in `src/module.ts` load type additions and must stay; a disable comment protects them.
- knip fails on a file, an export or a dependency nothing uses: remove it, or record why it stays in `knip.jsonc`.
- Oxfmt leaves code inside Markdown fences alone, so the manual's samples of real output stay as the server prints them.

## Architecture

### Start sequence

`src/main.ts` is the command line: it parses the arguments and calls `serve` (`src/serve.ts`), which does `readConfig`, `readOrCreateToken`, `buildServer`, the stop handling (`close-with-grace`), then `listen`. `argus serve` calls the same `serve` in its own process. A refused start is thrown: a `StartError` (`src/errors.ts`), printed by the caller as one line `argus: <message>` with exit code 1; anything else prints a stack. On a refused `listen` the stop handling is uninstalled: left installed, close-with-grace runs on `beforeExit` and exits with code 0. New operator-facing failures should be `StartError`s.

`buildServer` in `src/server.ts` assembles one Fastify instance, in an order that matters:

1. Fastify is created with `pluginTimeout: moduleTimeoutMs + 1000`, `forceCloseConnections`, and a `frameworkErrors` handler that checks the token before answering anything the router refuses. It cannot be dropped: it is also what cuts the socket of a WebSocket upgrade to a URL the router refuses, and without that the server does not finish closing.
2. `@fastify/websocket` is registered, with `handleProtocols: selectProtocol` and a custom `preClose` (close frame, 1 s grace, then cut).
3. The access `onRequest` hook is added, **after** the websocket plugin. Added before it, a refused upgrade keeps `app.close()` from finishing. `request.ws` (set by the plugin's own hook) decides what counts as an upgrade.
4. The root error handler, `/healthz` (the access hook lets a plain GET through when the router matched that route, `request.routeOptions.url`), `/core/skill`, `/core/skill/:module` and `/core/status`, each with a `schema.description`. There is no root not-found handler: Fastify's own runs the root hooks, so an unknown path still needs the token. The core does not parse URLs: an earlier version did, to find the module a path belonged to, and a `#` in the URL got past it. `/core/requests` answers the last 1000 answered requests from a ring in memory (`src/requests.ts`), filled by a root `onResponse` hook added before the modules (so their routes inherit it) and, for the requests the router refuses before any hook, by `frameworkErrors`; it keeps no caller, header, query or body, and leaves out itself, `/healthz` and WebSocket upgrades. `/core/updates`, `/core/update` and `/core/restart` are the server updating and restarting itself (see "The server updating itself" below).
5. `connectStores` (`src/stores.ts`).
6. Modules: `findModules` → `resolveModules` → `startModules`.
7. `app.ready()`. On any throw the app is closed first. A module's schema-build error is Fastify's own, which names the route.

Nothing listens until every module has started or failed.

### The server updating itself

A client without a shell on the server's machine (Nuit) asks `GET /core/updates`, then `POST /core/update` or `POST /core/restart`. The parts:

- The work is `argus update`'s: `src/updates.ts` (`updater`) only runs it as a process (`argus update --dry-run --json` to check, `argus update --json` to update), keeps what it answered, and restarts the server when something moved. The core imports nothing of the CLI; `serve` (`runUpdate` in `src/serve.ts`) runs `cli/src/main.ts` by its path, with the `--config` the server was given. The answer is checked against `UpdateReport` (`src/schemas.ts`), the one definition of what `argus update --json` prints.
- No timer: a check runs when a client asks and the last one is older than a minute (`CHECK_MAX_AGE_MS`), in the background; the answer never waits for it. An update waits for a running check, since both fetch into the same repositories, and no check starts during one. The last update's result is kept in `<stateDir>/update.json`, so the server that starts after the restart can say how it ended.
- What a process can do to itself comes into `buildServer` as `BuildOptions.self` (`Self` in `src/updates.ts`: `update`, `restart`). Only `serve` gives it; a server that is only built (`argus check`, tests) has none and the three routes answer 501 `ARGUS_UNSUPPORTED`. `test/updates.test.ts` passes a made-up `Self`; nothing there runs argus or restarts anything.
- The restart is in place (`control.restart` in `src/serve.ts`): close-with-grace is uninstalled, `app.close()` runs (bounded by `shutdownTimeoutMs`), then `process.execve` replaces the process with one of the same command line. The process id stays, which is the point: `argus start`'s pid file, a systemd unit (`Restart=on-failure` would not restart a clean exit) and a terminal all keep their server, and the core needs to know nothing of who started it. Do not replace it with "exit and let the supervisor restart" or a detached `argus restart`: both need the core to know the supervisor. If `execve` throws, the process exits with code 1.
- None of the three routes has `schema.agent`: no AI agent may update or restart the server.

### Config and state

- The config is one file: `--config`, else `ARGUS_CONFIG`, else `$XDG_CONFIG_HOME/argus/config.json` or `~/.config/argus/config.json` (`configLocation` in `src/config.ts`). The working folder plays no part.
- `prepareDefaults` (`src/config.ts`) runs first in `serve()`, `node src/main.ts token|init` and every `argus` command: it makes the default config from `argus.config.example.json` (stores off, so a first start needs no Docker) when there is none, never replacing one, and moves a state folder of the old name (`argusjs`) to `argus-server` once (not `argus`: another program owns that folder). `npm install` runs `node src/main.ts init` (the `prepare` script).
- `modulesDir` defaults to `CORE_MODULES_DIR`, the repository's `modules/`, whatever folder the config is in: there modules are workspaces and resolve the core's packages. A relative path in a config file resolves from the file's folder.
- `stateDir` (default `$XDG_STATE_HOME/argus-server` or `~/.local/state/argus-server`) holds the token, and for a server `argus start` started, `server.pid` and `server.log`.
- `autoRestart` is in the config schema but read only by `argus`.

### Modules: find, resolve, start

- `src/config.ts` and `src/manifest.ts` describe their input (the config file, a manifest's `argus` field) as one TypeBox schema each, checked by Ajv through `src/validate.ts`. The schema is the check, the defaults and the type; do not add hand-written checks next to it.
- `src/manifest.ts` reads each module folder's `package.json` only; no module code runs. It yields `Found` values. `claimed` is true when `argus.name` was valid: a folder with a broken manifest is listed under its folder name but claims no module name and no URL prefix.
- `src/resolve.ts` is pure. It decides, before anything is imported, which modules fail (invalid manifest, duplicate name, store not enabled, missing/disabled/failed need, cycle) and the start order (needs first, then by name). All by-name lookups use `Map`/`Set` or null-prototype objects, because a module may be named `constructor`.
- `src/loader.ts` imports and starts each module, one at a time, as a Fastify plugin in its own scope under `/api/<name>`. `src/module.ts` holds the types modules import as `argus` (mapped in `tsconfig.json`); modules import only types from `argus` and never load core code at runtime. The one package of the core they import at runtime is `@fastify/type-provider-typebox`, which Node finds because the modules folder is inside the repository; a `modulesDir` outside it must install its own.

The contract (`docs/module-contract.md`) is enforced in three places. `src/manifest.ts` checks the manifest: `description` (at most 200 characters), `version` (semver), `argus.core` and the ranges in `argus.needs.modules` (`{ name: range }`; the old list form is refused with a message saying what to write), `argus.updated`; `author` and `repository` are optional and only warned about, and a missing `MODULE.md` is a warning, not a failure. `src/resolve.ts` checks the ranges with `semver` against `CORE_VERSION` (the root `package.json` version) and against each needed module's version. `src/loader.ts` checks the settings against the schema a module exports as `settings` (`checkSettings`: Ajv through `validator`, defaults filled into a copy, `invalid settings: ...`). Warnings are logged as `module warning` and served in `/core/status` and `/core/skill/:module`. `argus check` (`cli/src/check.ts`) runs `buildServer` in its own process without listening and judges each module from `/core/skill/:module`. `MODULE.md` is written with the project skill `argus-module-docs` (`.claude/skills/argus-module-docs/SKILL.md`). Bump the core's version for a change to the contract, and the example modules' `argus.core` with it.

Every module must describe itself: `description` in its `package.json` (checked in `src/manifest.ts`) and `schema.description` on every route (checked by an `onRoute` hook the loader adds to the module's scope before its code runs; `addEndpoint` in `src/loader.ts` throws a `Reason` out of the module's own `app.get(...)`, so the module fails naming the route). The same hook records each route as an `Endpoint` on the module's record, which `GET /core/skill/:module` serves; `GET /core/skill` serves the core's own routes (recorded by a root `onRoute` hook, `/api/` excluded) and a line per module. The type of `schema.description` is declared in `src/module.ts`. So is `schema.agent` (`'read' | 'write'`, absent: no AI agent may call the route), which `addEndpoint` checks (a wrong value, or one on a WebSocket, fails the module naming the route) and records on the `Endpoint`; the gateway for agents (planned, `argus-agents`) reads it from `/core/skill`. The method does not say whether a route reads or writes (terminals and files read with `POST`), the route does.

The core decorates the root with `app.argus` (`src/server.ts`, typed in `src/module.ts`): `inject(options)` is Fastify's `inject` with the access token put on by the core, so a module can call any route as the operator without ever holding the token (the gateway for agents calls the routes it allows this way).

Beyond the manifest and `MODULE.md`, a module is plain Fastify: its returned object is its public API, and `app.modules` holds only the APIs of the modules it declared in `argus.needs.modules`.

### Fastify conventions (from the `fastify-best-practices` skill)

These apply to the core and to every module. The skill's rule files are in `.claude/skills/fastify-best-practices/rules/`; read the ones that touch the work before planning or reviewing it, and name the patterns in the plan.

- **Schemas are TypeBox, for requests and for answers.** Every route declares `body`/`querystring`/`params` where it takes them and a `response` schema for each status it answers, written with `Type.*` from `@fastify/type-provider-typebox`. The core applies the type provider for everyone: its own routes go through `app.withTypeProvider<TypeBoxTypeProvider>()`, and the `app` a module receives (`ArgusApp` in `src/module.ts`) is already typed with it, so a module never calls `withTypeProvider`. Types come from the schema (`Static<typeof X>`); do not write a schema and a separate hand-written type. Request objects set `additionalProperties: false`; request strings and arrays have upper bounds. The core's schemas are in `src/schemas.ts`; `modules/notes` shows the pattern for a module. The package is a dependency of the core, which modules use like the core's Fastify: a module's `package.json` lists only what the core does not provide.
- **Errors are Fastify's.** Every error answer has Fastify's own shape, `{ statusCode, code, error, message }`. The core does not have a format of its own: an earlier one (`{"error":{"kind","message"}}`) needed a custom not-found handler, pre-serialized bodies and a guard on modules' `onSend` hooks to defend it, and all of that was deleted. The core's refusals (`refuse` in `src/errors.ts`) are plain objects in that shape with the codes `ARGUS_UNAUTHORIZED`, `ARGUS_MODULE_FAILED`, `ARGUS_MODULE_DISABLED`, `ARGUS_MODULE_UNKNOWN` (404 from `/core/skill/:module`); they are sent, not thrown, so a module's own error handler never sees them. `answerError`, the root error handler, hands every error back to Fastify, except that a 5xx is answered with the message `internal error` and logged as `{ err }`. Do not add a root not-found handler or another error format.
- **Logs are structured.** Values go in the object, the message stays constant: `log.warn({ module: name }, 'the config has ...')`. Errors go as `{ err }`, except a store's error after start, which is logged as its `reason` in words (`src/stores.ts`): no part of a driver's error object is trusted to be free of the store's URL. The logger redacts the two headers that carry the token (`REDACTED` in `src/server.ts`), in addition to any redaction the caller of `buildServer` asks for.
- **Handlers and hooks return the value or the reply**, never call a `done`; a hook that refuses returns `refuse(...)`.

Where the code departs from the skill on purpose (each was a decision, so do not "fix" it without asking): a JSON config file instead of `env-schema` (the file is checked the way the skill asks, though: one TypeBox schema, validated with Ajv); the core's own token check instead of `@fastify/bearer-auth` (the WebSocket subprotocol path and the check before routing need it); the module loader instead of `@fastify/autoload`; the suite runs with concurrency 1; no CORS, helmet, rate limit or under-pressure while the server is loopback-only with one operator; no response schema declared for error statuses yet. Not built yet, and not decided against: request and connection timeouts, a WebSocket heartbeat and `maxPayload`, a readiness check that tests the stores.

### The operator CLI (`cli/`)

`argus` is a workspace of its own (`cli/`, package `argus-cli`, `bin` → `cli/src/main.ts`), a client of the core: it imports core code by relative path (`../../src/...`), and the core never imports it. It reads the config with `readConfig`/`configLocation`, plans with `findModules` + `resolveModules(found, resolveOptions(config))` (the same calls `buildServer` makes, so the CLI and the server cannot disagree on what the next start does), runs the server with `serve` from `src/serve.ts` in its own process (`argus serve`), and talks to a running server (`cli/src/client.ts`) for `status` and after a background start, checking the answer against the `Status` schema.

- `cli/src/main.ts` imports a command's code only when that command runs (`run`), and `src/main.ts` imports `serve.ts` only to serve: Fastify and the store clients take longer to load than most commands take to run. Keep a new command's import there too. `install.ts` imports all it needs statically on purpose: `argus update` may move the checkout under itself, and code imported after that would be the new one's.
- `argus start` (`cli/src/daemon.ts`) spawns `argus serve` detached, in its own session, stdout and stderr to `<stateDir>/server.log`, writes `<stateDir>/server.pid` (pid, and the port once the `listening` log line shows it), and waits for that line or the child's exit. `stop` sends SIGTERM and waits; it trusts a pid only while `ps` shows that process as this `cli/src/main.ts serve`. The pid file is the CLI's; the core knows nothing of it.

- `enable`/`disable` edit the config file and say a restart is needed; nothing reloads a module while the server runs (spec non-goal). The new file is written beside the old one, checked with `readConfig`, then renamed into place.
- `install`/`update`/`remove` (`cli/src/install.ts`, git and npm through `cli/src/git.ts`) manage modules kept in repositories of their own (`argus-<module>`), cloned into the modules folder like vim plugins into `pack/`; the core's `.gitignore` ignores `modules/*` except the core's own modules (a module leaves that list when it moves out). A module's version is a tag `v<version>`; the config's `modules.<name>.source` (read only by the CLI) records the source and the versions allowed (`owner/repo` is GitHub over ssh; `@<version>` pins, `@<range>`, `@<branch>`). The rule that must hold: nothing is installed or updated that breaks a module. `problemsOf` decides it (this core against `argus.core`, the needs' ranges, every dependent's range); `settle`/`tryMove` move modules on update, two together when only their new versions fit each other; a version must then pass `checkModules` (`argus check`'s own code), else the one before is put back. A clone is made in a dot folder of the modules folder, which `findModules` skips. A module's own `dependencies` go into its own `node_modules` (`npm ci`, else `npm install --no-package-lock`). Tests: `test/install.test.ts`, on git repositories made under `test/.tmp`, never the network.
- `argus update` also updates the core's own checkout (`planCore`, `moveCore`, `settleAll` in `cli/src/install.ts`), which has no version tags: it follows its branch's upstream, and moves (`git merge --ff-only`) only when strictly behind it. `settleAll` first settles the modules for the new core's version (the planner's functions take the core version as a parameter for this) and lets the core move only if no enabled module that works now is left broken; else it settles for this core and the core is `held`. `apply` then moves the core, the modules, and checks: with a new core, every module that kept the contract before (`working`, in this process) must keep it in a process of its own (`checkModulesAfresh` in `cli/src/check.ts`), because this process still runs the old code; anything broken, and `undo` puts the modules and the core (`git reset --keep`) back. Packages are installed with `npm install`, not `npm ci`: a server runs from that `node_modules` while it is updated. `npm install` rewrites `package-lock.json` on its own, so a changed lock file is put back before a move instead of refusing it. With `--json` the command prints an `UpdateReport` and never calls `applyToServer`: the server that ran it restarts itself.
- The checkout to update is the one the CLI runs from, or `ARGUS_CORE_DIR` (empty: none). `test/helpers.ts` sets it empty for the tests and every process they spawn, and `test/install.test.ts` (which does not import the helpers) in its own `envFor`: no test may fetch into or move the checkout it runs from. The tests of the core's update name a made-up core there (`coreCheckout`); the check after a move is then still made by the real code, so a module version in those tests must take the real core too.
- `status` never creates the token: a missing token file means no server has started with this config.
- `autoRestart` in the config schema is read only by the CLI (`cli/src/drift.ts`, `applyToServer`): with it on, `enable`/`disable` restart a server `argus start` started. `argus settings` (`cli/src/settings.ts`) edits it through `editConfig` (`cli/src/configfile.ts`), the one path that writes the config file. `drift.ts` also holds `differences` (config against the running server), shared by `status` and `modules`.
- `argus skill` (`cli/src/skills.ts`) is the one entry for AI agents: what Argus is (`cli/src/skill.md` before its `<!-- endpoints -->` marker), every endpoint from `/core/skill` and each `/core/skill/:module`, how to work with argus (the rest of `skill.md`), and the modules; without a server, the instructions and the modules on disk. `argus skill <module>` is one module, `argus skill all` everything; `all` is therefore a reserved module name (`RESERVED_NAMES` in `src/manifest.ts`). `argus` alone and `--help` end with a line pointing agents to it. `skill.md` is part of the CLI's interface: a change to a command, an output format or a message changes it in the same commit.
- Its failures are `CliError`s (`cli/src/output.ts`), printed like a `StartError`: `argus: <message>`, exit code 1; 2 for a wrong command line.
- It works through `npm link` only because Node resolves the link to the real path outside `node_modules`; it cannot be published as a package without a build step.

### Failure containment (the core promise)

A broken module must never stop the server or another module. This rests on Fastify behaviour that was verified, and that is easy to break:

- An error that reaches Fastify from a plugin poisons the whole start: every later `register` rejects. So the loader's wrapper catches everything from the module's function and never throws.
- `scope.after((err) => …)` inside the wrapper receives failures of plugins the module registered inside itself, including Fastify's plugin timeout. It is registered on the failure path too.
- Async `onReady` hooks are wrapped by overriding `addHook` on the module's scope (`guardOnReady`). Callback-style ones are passed through, so their failure stops the start.
- A module that is not running answers 503 on its whole prefix, with Fastify's router doing the matching. Its own routes are closed by an `onRequest` hook on its scope, added before its code runs. The paths that match none of its routes are closed by a not-found handler on the prefix: the loader registers one for a module that never got a scope (disabled, or failed before it was imported) and sets one on the scope of a module that failed while starting.
- Each module's state is logged exactly once, by the loader.

Not contained, by decision: a module's `onSend` hook that throws (it replaces the answers on that module's routes, the 401 included, with Fastify's error answer carrying the hook's message; the manual lists it under known limits), and a module route with an invalid JSON schema. Fastify compiles schemas at `ready()`, outside the module's scope, and wrapping the schema compiler would switch off Fastify's header-schema handling for every module. The start is refused with Fastify's error, which names the route.

### Access and secrets

- Every request needs the token except a plain, non-upgrade `GET /healthz`. The decision lives in `checkAccess` (`src/auth.ts`); callers pass whether the request is a real upgrade.
- A WebSocket may carry the token as the subprotocol entry `argus-token.<token>`, only on a real upgrade and only together with one more protocol; `selectProtocol` never selects the token entry.
- The token never appears in logs, stdout, stderr or error messages. Do not add header logging.
- Store start errors never print a URL, only host and port (`storeAddress`). Masking a printed URL leaked the password in three different ways during review; do not reintroduce a "redacted URL".
- `src/token.ts` refuses a token file with invalid content or one readable by other users.

### Stores

`connectStores` probes each enabled store with its own short-lived client before registering anything, because `@fastify/postgres` does not connect at registration. For Redis the core creates, connects and closes the client itself and hands it to `@fastify/redis`, because the plugin hung when Redis vanished mid-start. Both get an `error` listener so a store lost after start is logged instead of ending the process. A store that is not enabled is never contacted.

### Stopping

`close-with-grace` does it (`src/serve.ts`): SIGINT, SIGTERM, an uncaught exception or an unhandled rejection stops the server through `app.close()`; a second signal or error, or a stop longer than `shutdownTimeoutMs`, ends the process at once with exit code 1. Every other signal the package would handle is in its `skip` list and keeps Node's default action. SIGHUP is there on purpose: handling it left the process stuck writing its log to a dead terminal. The package's own log lines are switched off; the `onSecondSignal`, `onSecondError` and `onTimeout` callbacks log the same events with fields. It is installed once the server is built, so a signal during the start ends the process as signals do. An earlier hand-written version also ignored a repeated signal within 1 s (Ctrl-C under `npm start` arrives twice); that rule is gone, and the manual says to run `node src/main.ts` directly.

## Tests

`test/helpers.ts` is the shared toolkit:

- `testConfig(overrides)` builds a full `Config` with port 0 and fresh folders under the git-ignored `test/.tmp`.
- `makeModules(specs)` writes throwaway module folders (a new folder per call, since Node caches imports by path) and returns a `modulesDir`. Failure cases are written as inline module code this way. Each gets `argus.core: '*'`, a description, and an empty `MODULE.md` unless the spec says otherwise (`core`, `description`, `doc: null`); `needs.modules` may be a list, which becomes `*` ranges. Every route in inline code needs `schema.description`.
- `get`, `status`, `TOKEN`, `auth`, `within` (a time bound for a wait), `needStores`, `withStores`, and `byText` (the comparator to pass when sorting values for a comparison; a bare `sort()` is a lint error).

HTTP tests use `app.inject`. WebSocket and raw-URL cases use a real listening socket, since `inject` normalises some URLs. `test/cli.test.ts` spawns `src/main.ts`; every spawned server has a deadline, and a server killed by it fails the test. Every wait on a socket, child process or event is time-bounded; keep new tests that way.

`test/argus-cli.test.ts` spawns `cli/src/main.ts` (`spawnArgus`/`argus`) with its own `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and an `ARGUS_CONFIG` in the test's folder (`ARGUS_CONFIG: ''` for the default config). A test never lets a spawned process see the real home folder, and never lets a server listen on 7700: a config without `listen.port` means 7700, so a test that may start a server gives it port 0. Servers a test starts with `argus start` are registered (`backgroundDir`) and killed after it from their pid files.

## Other notes

- The `fastify-best-practices` skill in `.claude/skills/` applies to Fastify code here; see "Fastify conventions" above.
- `modules/hello` and `modules/notes` are the worked examples module authors copy; keep them idiomatic.
- Modules in repositories of their own (`terminals`, `files`, `journal`, `workspaces`) are developed where `argus install` puts them, `modules/<name>/`, each a git clone with its own `CLAUDE.md`, `MODULE.md` and `test/`. Their tests import the core's (`../../../src/...`, `../../../test/helpers.ts`) and the modules they need from beside them (`../../terminals/test/fake-hc.ts`); run them with `npm run test:modules`, and type-check one with `npx tsc --noEmit -p modules/<name>` (its `tsconfig.json` extends the core's). The core's own checks see only its own modules: `tsconfig.json`'s `include`, the `workspaces` of `package.json` (which `coreModules()` in `test/helpers.ts` reads, to give a test the modules a clean checkout has), and `.gitignore`. A module that leaves the core leaves all three lists. A release of a module is a tag `v<version>` matching its `package.json`; push the tag, then `argus update` takes it.
- Tests never reach a real herdr-core: `test/helpers.ts` sets `HC_SOCKET` to a socket that is never there, for the tests and every process they spawn (the modules' tests import it too).
- `.superpowers/`, where present, is scratch left by plan execution (task briefs, review reports). It ignores its own contents and is not part of the project.
