# Argus manual

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Module contract](module-contract.md)

- **Run the server** · [Requirements](#requirements) · [Start](#start) · [Configuration](#the-config-file) · [Stores](#the-stores) · [Access](#access)
- **Operate Argus** · [Status and API discovery](#what-the-server-says-about-itself) · [Updates and restarts](#updating-and-restarting-the-server-from-a-client) · [Modules](#the-modules) · [CLI](#the-argus-command)
- **Develop and troubleshoot** · [Write a module](#writing-a-module) · [Failed modules](#a-failed-module) · [Known limits](#known-limits) · [Working on the code](#working-on-the-code)

The Argus server loads modules from `modules/` at startup. The core provides Fastify, the module loader, token authentication and optional connections to PostgreSQL and Redis. The `argus` CLI manages the server and its modules. Run the commands in this manual from the repository root unless a section specifies another directory.

## Requirements

- Node.js 26 or later on macOS or Linux. Node runs the TypeScript files directly without a build step.
- Docker with Compose, only if you want Postgres or Redis.

## Start

```sh
npm install           # also makes ~/.config/argus/config.json from the example, when there is none
node src/main.ts      # or: argus start (in the background) or argus serve (see "The argus command")
```

The server listens on `127.0.0.1:7700`. It logs JSON lines on stdout. Stop it with Ctrl-C (SIGINT) or SIGTERM. Under `npm start` a Ctrl-C can cut the stop short (see the command line below); run `node src/main.ts` directly for a clean stop.
Closing the terminal kills the server without a clean stop (the modules' `onClose` hooks do not run): stop it with Ctrl-C or SIGTERM first, or run it under a supervisor.
A stop runs every module's `onClose` hooks. Requests still in flight are cut. WebSocket clients get a close frame (code 1001); those that do not answer it within 1 s are cut.
A supervisor (systemd, a process manager) must run `node src/main.ts` directly, not `npm start`: a signal sent to `npm` is not reliably passed on to the server.

Only `GET /healthz` is public. To print the access token in a second terminal, run the following command. Argus creates the token on first use.

```sh
npm run token
```

Then ask the server what it runs:

```sh
TOKEN=$(npm run --silent token)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7700/core/status
```

```json
{"version":"0.2.5","stores":{"postgres":false,"redis":false},"modules":[
  {"name":"hello","folder":"hello","version":"0.2.1","state":"running","needs":{"modules":[],"stores":[]}},
  {"name":"notes","folder":"notes","version":"0.2.1","state":"failed","needs":{"modules":["hello"],"stores":["postgres"]},"error":"needs postgres, which is not enabled"}]}
```

`hello` runs. `notes` fails because it needs Postgres, which is off by default. The server keeps running without it.

The command line:

```
node src/main.ts [serve | token] [--config <path>]
```

`serve` is the default. Exit codes: 0 after a clean stop or after `token`; 1 when the start is refused, when the server stops because of an uncaught error, when a stop takes longer than `shutdownTimeoutMs`, or when a second signal arrives during a stop; 2 for a wrong command line. A signal during the start ends the process at once.
Stopping is done by [`close-with-grace`](https://github.com/mcollina/close-with-grace): the first SIGINT or SIGTERM stops the server cleanly, and a second signal during the stop ends the process at once. Under `npm start` one Ctrl-C can reach the server twice (from the terminal and again from npm), which cuts the stop short; run `node src/main.ts` directly for a clean stop on Ctrl-C.
A refused start prints one line to stderr, for example:

```
argus: unknown config key "lisen"
```

Set `ARGUS_LOG` to a log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`) to change the default `info`; any other value stops the start.
At start the log names the config file in use (or says there is none) and the modules folder; a modules folder that does not exist is logged as a warning.

## The config file

The config is one file, `~/.config/argus/config.json` (`$XDG_CONFIG_HOME/argus/config.json` when that is set). The folder you start the server from plays no part. `--config <path>` or the `ARGUS_CONFIG` environment variable names another file; a relative path resolves against the working folder. A named file that does not exist stops the start.

The default file is made from `argus.config.example.json` when there is none: by `npm install` (its `prepare` script runs `node src/main.ts init`), and by any start of the server or command of `argus`. The folder gets mode 0700 and the file 0600, since a store URL may hold a password. A file that is there is never replaced: it is yours to edit. Every key in it is optional.

Only the config lives there. The modules stay with the core, in `modules/` of this repository, wherever the config is: there they are npm workspaces and find the packages the core installs.

```json
{
  "listen": { "host": "127.0.0.1", "port": 7700 },
  "stateDir": "/home/me/.local/state/argus-server",
  "modulesDir": "/home/me/argus/modules",
  "moduleTimeoutMs": 10000,
  "shutdownTimeoutMs": 10000,
  "autoRestart": false,
  "postgres": { "enabled": false, "url": "postgres://argus:argus@127.0.0.1:55432/argus" },
  "redis": { "enabled": false, "url": "redis://127.0.0.1:56379" },
  "modules": {
    "hello": { "enabled": true, "settings": { "greeting": "hi" } }
  }
}
```

- The values shown are the defaults, except `modules`, which is empty by default. `modulesDir` defaults to the `modules/` folder beside the core.
- `stateDir` holds the token. It defaults to `$XDG_STATE_HOME/argus-server`, else `~/.local/state/argus-server`.
- Relative paths in the file resolve against the file's folder.
- `moduleTimeoutMs` is how long one module may take to start. `shutdownTimeoutMs` is how long a stop may take.
- `autoRestart` is read by `argus`, not by the server: when it is true, `argus enable` and `argus disable` restart the background server at once. Switch it with `argus settings autoRestart on|off`.
- `modules.<name>.settings` is passed to that module. `"enabled": false` disables it: its code is never loaded.
- The example module `hello` takes one setting, `greeting`: a string of 1 to 100 characters, `hello` when absent. Its settings schema is checked by the core: any other value fails the module at start, and `/core/status` shows `invalid settings: "greeting" must be string`.
- An entry under `modules` for a module that is not in the modules folder is logged as a warning.
- An unknown key stops the start with a message naming it. This holds at the top level and inside `listen`, `postgres`, `redis` and each `modules.<name>`. A value of the wrong type also stops the start.
- A `listen.host` that is not a loopback address is allowed, with a warning in the log: the token then travels as plain HTTP.

## The stores

Postgres and Redis run in Docker. Start them from the repository folder:

```sh
docker compose up -d --wait
```

Postgres listens on `127.0.0.1:55432` and Redis on `127.0.0.1:56379`, each with a volume.

A store is used only when the config enables it. The example config names both and enables neither, so a first start needs no Docker. To use them, set `"enabled": true` for `postgres` and `redis` in `~/.config/argus/config.json`, then start the server (or `argus restart` it).

Now `/core/status` lists `notes` as running too.

- At start the server checks each enabled store with one round trip, waiting up to 5 s for it.
- An enabled store that cannot be reached stops the start, exit code 1. The message names the store, its host and port, and the reason. It never shows the URL or the password:

  ```
  argus: postgres is enabled but cannot be reached at 127.0.0.1:1: connect ECONNREFUSED 127.0.0.1:1
  ```

- A URL that cannot be parsed stops the start too. Write special characters in the password percent-encoded, for example `@` as `%40`.
- A store that goes away after the start is logged as an error (`"msg":"store error"`, with the fields `store` and `reason`). The server keeps running, calls to the store fail, and the client reconnects on its own. A Postgres query that cannot get a connection within 5 seconds fails instead of waiting.
- A store that is not enabled is never contacted, whether Docker runs or not.

## Access

- Every request needs the header `Authorization: Bearer <token>`. The only exception is `GET /healthz`, which answers `{"status":"ok"}` without it.
- A request without the right token gets status 401:

  ```json
  {"statusCode":401,"code":"ARGUS_UNAUTHORIZED","error":"Unauthorized","message":"missing or wrong token"}
  ```

- A browser cannot set that header on a WebSocket. So a WebSocket may instead offer the token as a subprotocol entry written `argus-token.<token>`, together with at least one other protocol. The server selects the first other protocol and never the token entry. An upgrade that offers only the token entry is refused.

  ```js
  const ws = new WebSocket('ws://127.0.0.1:7700/api/hello/echo', ['argus', 'argus-token.' + token])
  ```

- The token is 32 random bytes, kept in `<stateDir>/token` with mode 0600. The log names the file, never the token. Delete the file and restart to get a new token.
- An existing token file must hold one token as the server writes it (64 lowercase hex characters) and give group and others no permission at all (mode 0600 or 0400). Otherwise `serve` and `token` both stop with one line, exit code 1, and leave the file as it is:

  ```
  argus: token file /home/me/.local/state/argus-server/token does not hold a valid token; delete it to have a new one made
  argus: token file /home/me/.local/state/argus-server/token can be read by other users (mode 0644); run: chmod 600 /home/me/.local/state/argus-server/token
  ```

Errors are answered in Fastify's own shape, `{"statusCode":...,"code":...,"error":...,"message":...}`, whether the core refused the request, Fastify did, or a module's route failed. `code` tells them apart:

| code                                           | status    | when                                                                                                                                                                                                       |
| ---------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ARGUS_UNAUTHORIZED`                           | 401       | the token is missing or wrong                                                                                                                                                                              |
| `ARGUS_MODULE_FAILED`, `ARGUS_MODULE_DISABLED` | 503       | the path belongs to a module that is not running                                                                                                                                                           |
| `FST_ERR_...`                                  | 4xx       | Fastify refused the request: `FST_ERR_VALIDATION` for a body that fails the route's schema, `FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_BAD_URL` for a URL that cannot be decoded, such as `/%zz`, and so on |
| none                                           | 404       | no route matches: `{"message":"Route GET:/nope not found","error":"Not Found","statusCode":404}`                                                                                                           |
| none                                           | as thrown | a route threw an error; see "Errors in a route" below                                                                                                                                                      |

The token comes first for every request, including those Fastify refuses before any route is found: without the token, a URL that cannot be decoded or a route parameter longer than 100 characters is 401 too.

## What the server says about itself

Four routes of the core describe what runs and what it was asked. All need the token.

- `GET /core/status`: the stores the config enables, and each module with its state and, when it failed, why.
- `GET /core/skill`: what an agent needs first: the core's own endpoints, each with what it does, and every module in a line (name, version, state, description, number of endpoints).
- `GET /core/skill/<module>`: one module: its description, state, needs, and every endpoint it added, each with its method, URL, description, whether it is a WebSocket, and the JSON schemas of what it takes (`params`, `querystring`, `headers`, `body`) and answers (`response`). The endpoints are the routes the module added while it started, so a disabled module, or one that failed before its code ran, has `"endpointsKnown": false`. An unknown module is 404 with the code `ARGUS_MODULE_UNKNOWN`.

- `GET /core/requests`: the last 1000 requests the server answered, newest first, as `{"entries":[{"at","method","path","module","status","ms"}]}`: when the request arrived (ISO 8601, UTC), its method, its path as asked without the query, the module of `/api/<module>/…` (`null` for the core's own routes; read off the path, whether or not such a module is loaded), the status answered and the milliseconds it took. Every answered request is there whatever its status, a refused one and one no route matched included, and so is a request a module made from inside the server (`app.argus.inject`), with nothing that tells it apart. Not kept: `GET /core/requests` itself, `GET /healthz`, and WebSocket upgrades. Nothing of the caller, the headers, the query or the bodies is kept, so the token is never in it. The list is in memory only: a restart starts it empty, and the 1001st request drops the oldest.

`argus skill [<module>]` prints the first three as Markdown.

## Updating and restarting the server from a client

Three more routes of the core let a client (Nuit, `curl`) update a server and restart it without a shell on its machine. All need the token, and none is open to AI agents.

- `GET /core/updates`: whether something newer can be taken, as the last check found: `available`, and per part where it is and what it would move to. The check is `argus update --dry-run`, run beside the server; the answer comes at once, and an ask finding the last check older than a minute (or `?refresh=true`) starts a new one in the background: `checking` is then `true`, and asking again a few seconds later gives what it found. Nothing checks on a timer, so a server nobody watches asks no repository. A client that wants to show "an update is available" asks every few minutes.

  ```json
  {
    "checkedAt": "2026-12-12T10:15:04.512Z",
    "checking": false,
    "updating": false,
    "available": true,
    "core": { "now": "0.2.3", "commit": "9149c45", "latest": "0.2.4", "latestCommit": "1f0c2ab", "result": "update", "notes": [] },
    "modules": [
      { "name": "terminals", "now": "0.2.15", "latest": "0.2.18", "to": "0.2.18", "result": "update", "notes": [] },
      { "name": "files", "now": "0.1.4", "latest": "0.1.4", "to": null, "result": "current", "notes": [] }
    ],
    "error": null,
    "last": null
  }
  ```

  `result` is `update` (it would move, to `to`), `current`, `held` (something newer cannot be taken; `notes` say why, in `argus update`'s words), `pinned`, `changed` (changes of its own in its folder) or `missing`. `core` is `null` when the core is no git checkout. `error` is why the last check failed (the repositories were not reached, say); what was found before stays. `last` is how the last update asked for here ended: `{ "at", "ok", "error", "moved": [{ "core", "name", "from", "to" }], "restarted" }`; it is kept in `stateDir` (`update.json`), so it is there after the restart.

- `POST /core/update`: does what `argus update` does (the core and every installed module, to the newest versions that break no module, checked against the contract, or nothing moves), and answers `202 {"started":true}` at once. `GET /core/updates` says `updating: true` meanwhile. When something moved, the server restarts itself: the connection drops for a moment, and the server that answers next has `updating: false` and `last` saying what moved. When nothing moved, or the update was refused, there is no restart and `last` says so (`ok: false` with the reason in `error`). A second ask while one runs is answered 409 (`ARGUS_UPDATE_RUNNING`).
- `POST /core/restart`: restarts the server with the code and the config as they are on disk, as `argus restart` does for a background server; `202 {"restarting":true}`, then `GET /healthz` answers again once it is up.

Send these two without a body (a `Content-Type: application/json` with an empty body is refused by Fastify).

The restart is in place: the server stops as on a signal (`onClose` hooks run), then its process becomes a new one of the same command line, so the process id stays and whatever started it keeps it, be it `argus start`, systemd or a terminal; nothing has to be told. The log goes on where it was. A config with `listen.port` 0 gets another port by it. A server that is not started with `argus` or `node src/main.ts` (one only built in a test or by `argus check`) answers these routes 501 (`ARGUS_UNSUPPORTED`), and so does one on a system without `execve` (Windows).

## The modules

Two modules come with the server, in `modules/`; more live in repositories of their own and are installed with `argus install` (see "The argus command"). Each is described in full by its `MODULE.md` and by `argus skill <module>`.

- **`hello`** and **`notes`**: the worked examples for module authors: a greeting and an echo WebSocket, and notes kept in Postgres.

Installed with `argus install`, each from its own repository at [hundredeyed](https://github.com/hundredeyed):

- **`terminals`** ([argus-terminals](https://github.com/hundredeyed/argus-terminals)): terminals that stay alive, from [herdr-core](https://github.com/herdrdev/herdr-core), every herdr-core method a route, and the ACP agents that work in them. It needs herdr-core running.
- **`files`** ([argus-files](https://github.com/hundredeyed/argus-files)): folders, files and their git changes on any machine herdr-core reaches. It needs `terminals`.
- **`journal`** ([argus-journal](https://github.com/hundredeyed/argus-journal)): a record of the prompts sent to AI agents and of their answers, in Postgres, the ACP agents' conversations among them. It needs `terminals` and Postgres.
- **`workspaces`** ([argus-workspaces](https://github.com/hundredeyed/argus-workspaces)): workspaces from [hvm](https://github.com/kenaucly/hvm), on this machine or any host hvm reaches over ssh: applied from `hvm.yaml` and a Dockerfile, started, stopped, snapshotted, with commands and a terminal in them.

```sh
argus install hundredeyed/argus-terminals
argus install hundredeyed/argus-files
argus install hundredeyed/argus-journal
argus install hundredeyed/argus-workspaces
```

## The argus command

`argus` is the operator's command line, in the `cli/` workspace. `npm install` puts it in `node_modules/.bin`, so `npx argus` works inside the repository. To have it on your `PATH`, link it once:

```sh
cd cli && npm link    # undo with: npm unlink -g argus-cli
```

The link points at the source in this repository, so a change to `cli/` takes effect at once. Node strips types only outside `node_modules`, so `argus` works as a link to this repository, not as a package installed from a registry.

```
argus <command> [--config <path>] [--json]

  start             start the server in the background; returns once it listens
  stop              stop the server argus start started, and wait until it has stopped
  restart           stop the background server and start it again, applying the config
  logs              the log of the background server: the last -n lines (40), -f to follow
  serve             run the server in this terminal (foreground), logging JSON lines, until Ctrl-C or SIGTERM
  status            what the running server runs, and what in the config it does not run yet
  modules           what the next start would run, from the modules folder and the config
  enable <module>   enable a module in the config (takes a restart)
  disable <module>  disable a module in the config (takes a restart)
  install [<repo>[@<ver>]]  clone a module from its git repository at a version, and record it in the config
  update [<module>] move installed modules to the newest versions that break no module (--dry-run: only say)
  remove <module>   delete a module installed with install, unless another needs it
  skill [<module> | all]  for AI agents: every endpoint and how to work with argus; one module in full; or all of it
  check [<module>]  start the modules here, listening nowhere, and check each against the module contract
  settings [<name> [on|off]]  list the settings, show one, or set it (autoRestart)
  version           the version of argus, of the Argus server when it answers, and of Node (also --version, -v)
  token             print the access token
```

`argus` alone says what it is and lists the commands; `argus --help` adds the options. Both end with a line for AI agents, pointing them to `argus skill`, the one place an agent learns everything:

- `argus skill`: what Argus is; every endpoint of the core and of each module, in a line each; then how to work with `argus` (what each command reads and changes, the JSON formats, the messages and what to do about them, workflows, rules about the token, kept in `cli/src/skill.md`); then the modules. Without a server it still gives the instructions and the modules from the modules folder, and says how to get the endpoints.
- `argus skill <module>`: one module in full (below).
- `argus skill all`: the first, then every module in full, in one message.

The instructions ship with `argus`, so they always match the installed version, and an agent needs no separate skill file. Change them with the commands they describe.

`argus` finds the config as the server does: `--config`, else `ARGUS_CONFIG`, else `~/.config/argus/config.json`, made from the example by the first command that needs it (said on stderr). So it works from any folder. Exit codes: 0 when done, 1 when a command is refused (one line, `argus: <reason>`), 2 for a wrong command line (`argus: <reason>`, then a pointer to `--help`).

`argus start` runs the server in the background, in a session of its own (closing the terminal or a Ctrl-C in it does not reach it), with its log in `<stateDir>/server.log`, and returns once it listens, with the module table (each module's description cut to its first clause, and to the terminal's width):

```
✓ started the server in the background (pid 6744)
server   http://127.0.0.1:7700
log      ~/.local/state/argus-server/server.log

   MODULE  VERSION  STATE    NEEDS            DESCRIPTION
●  hello   0.2.1    running                   The example module
✗  notes   0.2.1    failed   hello, postgres  Short text notes kept in Postgres and counted in Redis when it is there
   └ needs postgres, which is not enabled

stop it: argus stop · its log: argus logs -f
```

A start that fails exits 1 with the server's own reason, and leaves nothing running. `<stateDir>/server.pid` names the process, so `argus stop` (SIGTERM, then a wait for the clean stop), `argus restart` (applies an `enable` or `disable`) and `argus status` find it; a pid is trusted only while that process is still `argus serve` from this repository. `argus logs` prints the last lines of the log, laid out as time, level and message in a terminal, raw JSON lines when piped or with `--json`; `-f` follows it across restarts. Each start keeps the log before it as `server.log.1`.

`argus serve` runs the server in the `argus` process itself, exactly as `node src/main.ts` does (both call `serve` in `src/serve.ts`): the same log, the same clean stop on Ctrl-C or SIGTERM, the same exit codes, and a refused start as one line, `argus: <reason>`. There is no process in between, so a Ctrl-C reaches the server once, unlike under `npm start`. It runs in the foreground; to apply an `enable` or `disable`, stop it and run it again.

`argus modules` needs no server. It reads the manifests and the config and resolves them as the next start would; no module code runs, so a module that would fail while starting is listed as one that starts:

```
config   ~/.config/argus/config.json
modules  ~/argus/modules

   MODULE  VERSION  NEXT START  NEEDS            DESCRIPTION
●  hello   0.2.1    starts                      The example module
✗  notes   0.2.1    fails       hello, postgres  Short text notes kept in Postgres and counted in Redis when it is there
   └ needs postgres, which is not enabled
```

`argus enable` and `argus disable` set the module's `enabled` in the config file. They refuse a module that is not in the modules folder and a config the server would refuse. The rest of the file stays as it was, rewritten with two-space indentation; the file keeps its mode. Enabled is the default, so `enable` removes the key, and the module's entry when nothing else is left in it. The server reads the config only when it starts, so the change takes a restart; the command lists what the next start does differently:

```
✓ disabled hello in ~/.config/argus/config.json

on the next start:
  hello: starts → disabled

↻ restart the server to apply it
```

When the server of the config is running, `argus modules` marks each module it does not yet run as the config says with `↻ restart`, lists the differences, and says how to apply them. `--json` adds `pending` (null with no server answering) and a `restartNeeded` flag per module.

After a change, `enable` and `disable` end by saying what applies it: `↻ restart needed to apply it: argus restart` for a server `argus start` started, a note to stop and start again a server started some other way, or that no server runs. With `autoRestart` on they restart the background server themselves and print the new module table. `argus settings` lists the settings of `argus` (for now only `autoRestart`, off by default), `argus settings autoRestart` shows one, and `argus settings autoRestart on` sets it in the config file; a setting at its default is left out of the file.

**Modules from their own repositories.** A module may live in a git repository of its own, named `argus-<module>` (for example `hundredeyed/argus-terminals`), its versions being the repository's tags `v<version>`, each holding that version in its `package.json`. `argus install` clones one into the modules folder, as vim's plugin managers clone a plugin into `pack/`, and records where it came from in the config; the core's git ignores what it installs (`.gitignore`: everything in `modules/` but the core's own).

```sh
argus install hundredeyed/argus-terminals          # the newest version (GitHub over ssh; a git URL or a path work too)
argus install hundredeyed/argus-journal@0.1.0      # exactly this one: pinned, update leaves it
argus install hundredeyed/argus-files@^0.1         # the newest 0.1.x, now and on every update
argus install hundredeyed/argus-files@main         # a branch, followed by update
argus install                                      # every module the config records: a new machine
```

```json
"modules": { "terminals": { "source": "hundredeyed/argus-terminals" }, "files": { "source": "hundredeyed/argus-files@^0.1" } }
```

Nothing is installed or updated that would break what is there. A version is taken only when this core is one its `argus.core` takes in, the modules it needs are there in versions it takes, and every module already there that needs it takes its version; then it must pass `argus check`, or the version there before stays. `install` takes the newest version that fits and names the newer ones it passed over, with why; when none fits it changes nothing, and a missing module it needs is named with the command that installs it. `argus update` does the same for every installed module, moving two together when they only work in their new versions together; a module that cannot move stays, with the reasons under it. `--dry-run` only says:

```
   MODULE     NOW            LATEST         RESULT
●  (argus)    0.2.3 9149c45  0.2.4 1f0c2ab  would update to 0.2.4 1f0c2ab
○  files      0.1.0          0.1.0          up to date
●  terminals  0.2.0          0.3.0          would update to 0.2.1
   └ files needs terminals ^0.2.0: 0.3.0 would break it
```

`argus update` updates argus itself too, the first row: the core's own checkout (the server and this command line) moves along the branch it follows, when that branch is ahead of it; its version and its commit are both shown, since a commit may change argus and leave the version. The core moves only when every module that works with this core works with the new one, as it is or in a version it moves to at the same time (a module the config disables holds nothing back); otherwise it `stays at` its version, with the modules that hold it under it. After the move its packages are installed (`npm install`, when the lists of packages changed) and every module that kept the contract before is checked again, by the new core's own code: if one breaks it, the core and the modules go back to where they were. A checkout that follows no branch (`follows no branch`), has commits its branch lacks, or has changes of its own in files the update brings (`has local changes`) is left alone; the lock file is npm's and is put back before the move. A checkout that is ahead of its branch, as where argus is developed, is up to date.

`argus update --json` prints what it did (with `--dry-run`: would do) as `{ "dryRun", "changed", "core", "modules" }`, the parts as in `GET /core/updates` above, and leaves the restart to whoever asked.

`argus update <module>` moves that one only, and not the core. A module installed from a branch follows it; one with changes of its own in its folder is left (`has local changes`). `argus remove <module>` deletes an installed module and its config entry, and refuses while another module needs it. `argus modules` shows each module's source in a `SOURCE` column (`source` in `--json`). All three take a restart, as `enable` does. A module runs in the server with the server's rights: install only what you trust. A module's own packages (its `dependencies`) are installed into its own `node_modules` with `npm`, from its lock file when it has one; what the core provides, it finds in the core's.

`argus check [<module>]` tests modules against [the contract](module-contract.md) without a server: it starts the modules of the config in its own process, listening nowhere, and lists for each its errors (it breaks the contract: exit code 1), warnings (no `MODULE.md`, sections it lacks) and tips (no settings schema, schemas without `examples`). A module that needs a store or module the config does not give is reported as not started, which is not an error. A module the config disables is left out, named in one line at the end; `argus check <module>` checks its manifest only.

`argus skill <module>` asks the running server for `/core/skill/<module>` and prints it as Markdown for an agent: what the module does, its version, author, repository and date, the core versions it works with, its state and needs, where it is served, its `MODULE.md`, its settings from the schema, and each endpoint with its description and what it takes and answers, schemas written as short types (`{ id: integer, text: string (1..10000) }`). `argus skill` alone prints the overview from `/core/skill`. `--json` prints the server's answer as it is. A server that runs an older argus, without these routes, is named as such, with `argus restart` to update it.

`argus status` asks the server of the config (`listen.host` and `listen.port`, with the token from `stateDir`) for `/core/status`, and lists what in the config the server does not run yet: a store switched, a module enabled or disabled, a module folder added or removed. It makes no token: with none in `stateDir`, no server has started with this config.

```
server   http://127.0.0.1:7700 (Argus server 0.2.0)
config   ~/.config/argus/config.json
stores   ○ postgres off   ○ redis off

   MODULE  VERSION  STATE    NEEDS
●  hello   0.2.0    running
✗  notes   0.2.0    failed   hello, postgres
   └ needs postgres, which is not enabled

⚠ the config differs from what the server runs; restart the server to apply it:
  • hello: disabled in the config, running on the server
```

In a terminal the output is in colour (green for running, red for failed, grey for disabled). Colour comes from Node's own `util.styleText`, with no library: it is left out when the output is not a terminal or `NO_COLOR` is set, and forced with `FORCE_COLOR`. The icons and the words stay either way, and the home folder is shown as `~`; messages and JSON keep full paths. `--json` prints the same as JSON for `status` and `modules`: read that from a program, not the tables.

## Writing a module

The rules a module follows are one document, **[docs/module-contract.md](module-contract.md)**: the manifest fields, the code, settings, endpoints, `MODULE.md`, versions, and what the core checks. This section shows them at work. `argus check` tests a module against them, and the `argus-module-docs` skill (`.claude/skills/argus-module-docs/SKILL.md`) writes its `MODULE.md`.

A module is a folder under `modules/` with a `package.json`, an `index.ts` (or `index.js`) and a `MODULE.md`. This one is called `greeter` and uses the `hello` module.

`modules/greeter/package.json`:

```json
{
  "name": "argus-module-greeter",
  "version": "0.1.0",
  "description": "Greets a list of people, through the hello module.",
  "private": true,
  "type": "module",
  "dependencies": {},
  "argus": {
    "name": "greeter",
    "core": "^0.2.0",
    "updated": "2026-11-24",
    "needs": { "modules": { "hello": "^0.2.0" } }
  }
}
```

`modules/greeter/index.ts`:

```ts
import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

// The module's public API: what other modules get as app.modules.greeter.
export interface GreeterApi {
  greetAll(names: string[]): string[]
}

declare module 'argus' {
  interface ArgusModules { greeter: GreeterApi }
}

// The module's settings. The core checks the config's modules.greeter.settings against this schema before the module
// runs and fills in the defaults; settings that do not fit fail the module, with the reason in /core/status.
export const settings = Type.Object(
  {
    names: Type.Array(Type.String({ maxLength: 100 }), {
      maxItems: 100,
      default: ['you'],
      description: 'Who GET /api/greeter/ greets.',
      examples: [['Ada', 'Linus']],
    }),
  },
  { additionalProperties: false },
)

// What GET /api/greeter/ answers. Fastify serializes the answer with this schema, and the handler is typed by it.
const Greetings = Type.Object(
  { messages: Type.Array(Type.String()) },
  { examples: [{ messages: ['hello, Ada', 'hello, Linus'] }] },
)

const greeter: ArgusModule<GreeterApi, Static<typeof settings>> = async (app, { names }) => {
  const { hello } = app.modules                        // declared in needs.modules

  const greetAll = (list: string[]) => list.map((name) => hello.greet(name))
  let calls = 0

  // GET /api/greeter/
  app.get('/', { schema: { description: 'Greets every name in the settings.', response: { 200: Greetings } } }, async () => {
    calls += 1
    return { messages: greetAll(names) }
  })

  // Runs when the server stops.
  app.addHook('onClose', async () => {
    app.log.info({ calls }, 'greeter stopping')
  })

  return { greetAll }
}

export default greeter
```

With `"modules": { "greeter": { "settings": { "names": ["Ada", "Linus"] } } }` in the config, `GET /api/greeter/` answers `{"messages":["hello, Ada","hello, Linus"]}`.
With `"names": "Ada"` instead, the module fails at start, and `/core/status` shows `invalid settings: "names" must be array`.

`modules/greeter/MODULE.md` is the long description: the sections `## Purpose`, `## Problem` and `## Examples` at least, written with the `argus-module-docs` skill. Without the file the module still loads, with a warning.

The default export is an async function `(app, settings)`, which the server registers as a Fastify plugin; a callback-style plugin `(app, opts, done)` is not supported and fails the module. Each module runs in its own Fastify scope with the prefix `/api/<name>`, so its routes, hooks and decorators do not reach other modules. Routes, hooks, schemas, `app.log` and `onClose` work as in any Fastify plugin. Log lines from a module carry `"module":"<name>"`.

Every module says what it does, and so does every endpoint it adds. An agent or a person learns the module from them, with `GET /core/skill/<module>` or `argus skill <module>`:

- `description` in `package.json`: what the module does, in one sentence of at most 200 characters. A module without one is not loaded.
- `schema.description` on every route, WebSocket routes included: what the endpoint does. The core checks each route as the module adds it; a route without one fails the module, naming the route: `route POST /api/greeter/items/:id has no schema.description: say what every endpoint does`. It is the key `@fastify/swagger` reads too.
- `examples` on body and answer schemas, as above: `argus skill` shows them with the endpoint.
- `app.argus.inject(options)` calls a route of the server from inside it, as the operator: Fastify's `inject` with the access token put on by the core, which the module never sees. A module that serves other callers (AI agents) uses it for what it decided they may reach.
- `schema.agent` on a route an AI agent may call: `'read'` (it only reads) or `'write'` (it changes something). Without it no agent may call the route. Mark only what an agent needs and cannot misuse; a WebSocket route takes none. `GET /core/skill/<module>` lists each endpoint's `agent`.

The Argus server adds three things to Fastify:

1. **The manifest**: the `argus` field in `package.json`. `name` (`[a-z][a-z0-9-]*`, unique) is the URL prefix and the key in `app.modules`; the folder name and the npm `name` do not matter. `core` is the range of core versions it works with. `needs.modules` names the modules it calls, each with a version range. `needs.stores` lists `postgres` and/or `redis`. Both are optional.
2. **The return value**: the object the function returns is the module's public API. Returning nothing means it has none. Anything else fails the module.
3. **`app.modules`**: the APIs of the modules listed in `needs.modules`, and only those. A module that needs another always starts after it.

The stores:

- A store listed in `needs.stores` is available as `app.pg` (from `@fastify/postgres`) or `app.redis` (from `@fastify/redis`). When that store is not enabled, the module fails with `needs postgres, which is not enabled`.
- A store that is only nice to have is not listed; check `app.hasDecorator('redis')` (or `'pg'`) in the module.
- By convention, a module keeps its tables in a Postgres schema named after itself (`-` becomes `_`) and its Redis keys under `<name>:`. Nothing enforces this.

Route schemas: every route declares what it takes and what it answers, as TypeBox definitions, the way `modules/notes` does. One definition validates the request, serializes the answer, and gives the types of `request.body` and of the handler's return value:

```ts
import { Type } from '@fastify/type-provider-typebox'

const Note = Type.Object({ id: Type.Integer(), text: Type.String() })
const AddNoteBody = Type.Object({ text: Type.String({ minLength: 1, maxLength: 10_000 }) }, { additionalProperties: false })

app.post('/', { schema: { description: 'Adds a note.', body: AddNoteBody, response: { 201: Note } } }, async (request, reply) => {
  reply.code(201)
  return api.add(request.body.text)
})
```

- The core provides `@fastify/type-provider-typebox`, and the `app` a module receives already has its type provider applied: import `Type` and write the schema, nothing else. A module lists a package in its own `package.json` only when the core does not have it.
- That holds for a modules folder inside this repository, where Node finds the core's packages. With `modulesDir` pointing outside it, a module must list and install every package it imports, this one included, in its own folder.
- An answer is sent with only the properties its schema lists, so a field added to a database row does not leak into the API by accident.
- Give every string and array in a request an upper bound, and set `additionalProperties: false` on request objects.
- A route schema Fastify cannot compile stops the whole start (see Known limits). A schema written with TypeBox is valid by construction.

Errors in a route: throw, and Fastify answers in its own shape. A request that fails the route's schema is answered 400 before the handler runs. An error with a `statusCode` from 400 to 499 is answered with that status and its message. Any other error is a fault in the server: the answer has status 500 (or the 5xx the error names) and the message `internal error`, and the error itself is logged, on a line with `"msg":"request failed"` and the request's `reqId`. A module that wants different answers sets its own handler with `app.setErrorHandler`, which applies to errors in its routes only.

Logging: pass values as fields and keep the message constant, `app.log.info({ calls }, 'greeter stopping')`, so the log can be searched by field. Inside a route use `request.log`, which adds the request's `reqId`. Never log request headers: the token travels in them.

The types come from `argus`, which `tsconfig.json` maps to `src/module.ts`. `import type` is removed when Node runs the file, so a module never loads core code. `npm run check` type-checks `src/` and `modules/`; type errors never stop a start.

To add a module:

1. Copy its folder into `modules/`.
2. Run `npm install` (each module folder is an npm workspace and may have its own dependencies).
3. Check it: `argus check <name>`.
4. Restart the server (`argus restart`).

A folder that has no `package.json`, or no `argus` field in it, is skipped with a warning. Folders starting with `.` and `node_modules` are skipped silently.

## A failed module

A module fails when its manifest is invalid, its name is taken twice, it needs a store that is not enabled, it needs a module that is missing, disabled or failed, it is part of a cycle of needs, its import throws, its default export is not a function, its default export is a callback-style plugin `(app, opts, done)`, its function throws or does not finish within `moduleTimeoutMs`, a plugin registered inside the module fails or never finishes, one of its async `onReady` hooks throws, rejects or does not finish within `moduleTimeoutMs`, or it returns something that is neither an object nor nothing.
The server starts anyway. The failure is logged at error level, and `/core/status` lists the module with its reason:

```json
{"name":"notes","folder":"notes","version":"0.2.1","state":"failed","needs":{"modules":["hello"],"stores":["postgres"]},"error":"needs postgres, which is not enabled"}
```

Every path under its prefix answers 503, including routes it registered before it failed (for a module that fails late, in an `onReady` hook, only the routes it registered do; other paths under its prefix answer 404):

```json
{"statusCode":503,"code":"ARGUS_MODULE_FAILED","error":"Service Unavailable","message":"notes: needs postgres, which is not enabled"}
```

A disabled module is listed as `disabled` and its paths answer 503 with the code `ARGUS_MODULE_DISABLED`. A failed module is absent from `app.modules`, and modules that need it fail without being loaded. Its `onClose` hooks still run when the server stops.

## Known limits

- A crash in any module ends the server, since all modules share one process. Once the server has started, an uncaught exception or an unhandled rejection outside a request stops it cleanly first (the `onClose` hooks run) and exits with code 1; a call to `process.exit` ends it at once.
- A module route with an invalid JSON schema stops the start. Fastify checks schemas after all modules have loaded, outside the module's scope, so this cannot be contained. Fastify's error names the route, and with it the module:

  ```
  FastifyError: Failed building the validation schema for POST: /api/bad, due to error schema is invalid: data/type must be equal to one of the allowed values, ...
  ```

  Fix the module, or disable it in the config to start without it:

  ```json
  { "modules": { "bad": { "enabled": false } } }
  ```

- An `onReady` hook written in the callback style (`(done) => ...`) is not contained: if it fails, the start stops. Write `onReady` hooks as async functions.
- A module's `onSend` hooks run for every answer on its routes, the core's 401 and 503 included. A hook that throws replaces the answer with Fastify's error answer carrying the hook's message, so a caller without the token can read that message.
- A module that fails late (one of its `onReady` hooks throws or never finishes) was already running when the modules that need it started. Those keep running and keep using its API, while its own routes answer 503.
- A module that failed after starting work (a timer, a connection, a function that timed out and is still running) may leave that work running until the server stops.
- A module is as privileged as the server. Nothing is sandboxed.
- Staying out of another module's Postgres schema and Redis keys is a convention.
- Type errors do not stop a start; they show in the editor and in `npm run check`.
- Adding, removing or changing a module takes a restart.
- An update of the core follows a branch, not version tags: every commit on the branch a server's checkout follows is an update to it.
- One operator, one token, no accounts.

## Working on the code

The code style is checked by tools, and the same checks run in three places: on your commit, in CI, and on request.

```sh
npm run verify     # format check, linter, type check, unused code: everything but the tests
npm run fmt        # format every file with Oxfmt
npm run lint:fix   # let Oxlint fix what it can, then list the rest
npm test           # the suite; start the stores first, or the store tests are skipped
```

- **Format**: Oxfmt, set up in `.oxfmtrc.json` (no semicolons, single quotes, 120 columns, sorted imports). Code blocks inside Markdown are left as written.
- **Lint**: Oxlint with type information, set up in `.oxlintrc.json`. The rules are typescript-eslint's `strict-type-checked` and `stylistic-type-checked` sets plus Oxlint's `correctness` and `suspicious` categories. A warning fails the run.
- **Types**: `tsc --noEmit`, with `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch` on top of `strict`.
- **Unused code**: knip reports files, exports and dependencies nothing uses.

`npm install` sets up a pre-commit hook (lefthook, `lefthook.yml`). On each commit it runs the linter's fixes and the formatter over the staged files and stages the result; a finding it cannot fix stops the commit. The type check, knip and the tests do not run on commit. CI (`.github/workflows/ci.yml`) runs `npm run verify` and the suite against the Docker stores, and fails if a test was skipped.

When a rule is wrong for one line, switch it off for that line and say why, after `--` or in a comment above:

```ts
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason
```

The Oxc editor extension formats on save and shows lint findings as you type.
