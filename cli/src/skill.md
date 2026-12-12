## What Argus is

Argus is two things: **the Argus server** and **argus**, its command line (the tool printing this page). The Argus server is a Node.js server (Fastify) whose features all come from modules: folders under a modules folder, each with a `package.json` whose `argus` field names the module and what it needs (other modules, the stores `postgres` and `redis`). The server finds and starts them when it starts.

- The server listens on loopback, by default `127.0.0.1:7700`. A module's routes are under `/api/<module>/`.
- Every request needs one access token (`Authorization: Bearer <token>`), except `GET /healthz`.
- The config is one JSON file, read only when the server starts. Every module in the modules folder starts unless the config disables it (`"modules": { "<name>": { "enabled": false } }`).
- A module that cannot start fails alone: the server and the other modules keep running, and its paths answer 503. Modules that need a failed or disabled module fail too.
- Nothing is reloaded while the server runs. **Any change to the config or the modules folder takes a restart.**
- `argus` is its command line. These instructions ship with it, so they match the `argus` you are running.

<!-- endpoints -->

## What argus does, and what it does not

| Command                          | Needs the server               | Changes anything                    |
| -------------------------------- | ------------------------------ | ----------------------------------- |
| `argus start`                    | starts it                      | the server's pid and log            |
| `argus stop`                     | yes                            | stops the server                    |
| `argus restart`                  | starts it when none runs       | restarts the server                 |
| `argus logs`                     | no                             | no                                  |
| `argus serve`                    | is the server                  | no                                  |
| `argus status`                   | yes                            | no                                  |
| `argus modules`                  | no                             | no                                  |
| `argus enable <module>`          | no                             | the config file                     |
| `argus disable <module>`         | no                             | the config file                     |
| `argus install [<repo>[@<ver>]]` | no (checks the module itself)  | the modules folder, the config file |
| `argus update [<module>]`        | no (checks the modules itself) | the modules folder, argus itself    |
| `argus remove <module>`          | no                             | the modules folder, the config file |
| `argus skill [<module> \| all]`  | for endpoints                  | no                                  |
| `argus check [<module>]`         | no (starts the modules itself) | no                                  |
| `argus settings ...`             | no                             | the config file (setting)           |
| `argus token`                    | no                             | creates the token when none         |
| `argus version`                  | for the server's version       | no                                  |

`argus start` runs the server in the background and returns; `argus serve` runs it in the foreground and does not return while it runs. `stop`, `restart` and `logs` act only on a server `argus start` started. argus does not switch stores and does not change a module's settings. For those, edit the config file by hand (see below) or ask the operator.

## Finding the config

argus reads the config the way the server does: `--config <path>`, else the `ARGUS_CONFIG` environment variable, else `~/.config/argus/config.json` (`$XDG_CONFIG_HOME/argus/config.json` when that is set). The working folder plays no part. The default file is made from the repository's `argus.config.example.json` by the first command or start that needs it (`argus: created config file ...` on stderr), and is never replaced after. The modules are not there: they are the `modules/` folder beside the core, unless the config's `modulesDir` names another. `status` and `modules` name the file they read (a `config` line, or the `config` field in JSON; `none: the defaults apply`, or `null`, means there is no file), and `check` names the modules folder it checked (`modulesDir` in JSON); `enable`, `disable`, `install`, `remove` and `settings` name the file they write. Check it is the file you expect before you act on the output.

## Read JSON, not the tables

`status`, `modules`, `check`, `skill`, `update` and `version` take `--json` (`logs --json` prints the server's raw JSON lines). Parse that; the tables are for people and may change. `argus version --json` is `{ "argus": "0.2.2", "server": { "version": "0.2.3", "url": "http://127.0.0.1:7700" }, "node": "26.13.0" }`, with `server` `null` when no server of the config answers. The human output has no colour codes when it is not written to a terminal (set `NO_COLOR=1` to be sure); its icons (`●` running or starts, `✗` failed, `○` disabled) and words are plain text. The module tables of `status`, `modules` and `start` list disabled modules last, and end with a `DESCRIPTION` column: each module's description cut to its first clause, and in a terminal cut further to the line's width (with `…`, or left out when there is no room); the whole description is in `argus modules --json`.

`argus modules --json`: what the next start would run. No module code runs, so a module that would fail while starting shows as `starts`.

```json
{
  "config": "/home/me/.config/argus/config.json",
  "modulesDir": "/home/me/argus/modules",
  "pending": ["notes: enabled in the config, disabled on the server"],
  "modules": [
    {
      "name": "notes",
      "folder": "notes",
      "version": "0.2.1",
      "description": "Short text notes kept in Postgres and counted in Redis when it is there, with add() and list() for other modules: the worked example of a module that uses the stores.",
      "nextStart": "fails",
      "needs": { "modules": ["hello"], "stores": ["postgres"] },
      "error": "needs postgres, which is not enabled",
      "restartNeeded": true,
      "source": null
    }
  ]
}
```

`nextStart` is `starts`, `disabled` or `fails`; `error` is there only with `fails`. `source` is where `argus install` took the module from (`owner/repo@^0.2`), `null` for one put in the modules folder some other way. When the server of the config answers, `pending` lists what a restart would change (empty: it runs this config) and `restartNeeded` marks each module concerned; with no server answering, `pending` is `null` and every `restartNeeded` is `false`.

`argus status --json`: what the running server runs, and what in the config it does not run yet.

```json
{
  "server": "http://127.0.0.1:7700",
  "config": "/home/me/.config/argus/config.json",
  "background": {
    "pid": 64080,
    "log": "/home/me/.local/state/argus-server/server.log",
    "startedAt": "2026-11-27T23:18:58.515Z"
  },
  "status": {
    "version": "0.2.3",
    "stores": { "postgres": false, "redis": false },
    "modules": [
      {
        "name": "hello",
        "folder": "hello",
        "version": "0.2.1",
        "state": "running",
        "needs": { "modules": [], "stores": [] }
      }
    ]
  },
  "pending": ["hello: disabled in the config, running on the server"]
}
```

`background` is the server `argus start` started (`null` when it was started some other way). `state` is `running`, `failed`, `disabled` or `pending`; `error` is there with `failed`. `pending` lists what a restart would change: a store switched, a module enabled or disabled, a module folder added or removed. An empty `pending` means the server runs the config as it is.

## Exit codes and messages

- `0`: done. Warnings about the modules folder or the config go to stderr as `argus: warning: ...` and do not change the exit code.
- `1`: refused. One line on stderr, `argus: <reason>`. Nothing was changed, with two exceptions: `argus install` alone exits 1 when some module could not be installed, after installing the ones that could (each failure is a `✗ <module>: <why>` line); and a `start` or `restart` that gives up waiting (`the server (pid N) has not listened after ...`) leaves that server running: `argus logs` shows how it goes.
- `2`: wrong command line.

| Message (after `argus: `)                                                    | What it means, what to do                                                                     |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `no token in <dir>: no server has started with this config`                  | The server never ran with this config. Wrong `--config`, or start the server first.           |
| `no server is listening at <host:port>: is it running, ...`                  | The server is down, or runs with another config. Use `argus modules` to see the plan offline. |
| `the server at <host:port> refused the token in <file>: ...`                 | Something listens there, but with another state folder: you have the wrong config.            |
| `no module named "<x>" in <dir> (it has a, b)`                               | Typo, or the wrong modules folder. The list shows the names there are.                        |
| `cannot install <source>: <version>: <why>`                                  | No version of the module fits: the reasons are those of the newest. See "Install a module".   |
| `<x> was not installed with argus install, ...`                              | update and remove manage only modules installed with install; use enable and disable.         |
| `unknown config key "<key>"`, `"<key>" must be ...`, `... is not valid JSON` | The config file is broken; the server would refuse to start too. Fix the file.                |

## Learn what a module offers

Before you call a module, ask what it has. This page lists every endpoint in a line. `argus skill <module>` gives one module in full: what it does, its version, author and repository, its state, where it is served, its `MODULE.md` (purpose, problem, examples, API for other modules, storage, failure modes, security), its settings from the schema, and every endpoint with what it does, what it takes (path parameters, query, headers, JSON body) and what it answers, per status, as short types with examples. `argus skill all` prints this page and then every module in full, in one message. `--json` gives the server's own answers, with the full JSON schemas: `argus skill <module> --json` is `GET /core/skill/<module>`; `argus skill --json` is `{ "server", "index" }`, `index` being `GET /core/skill`, and `argus skill all --json` adds `modules`, every module's answer. Without a server, `argus skill --json` and `argus skill all --json` give `{ "server": null, "reason", "modules" }`, the modules from the modules folder, and `argus skill all` prints this page with no module in full. Read them rather than guessing URLs or bodies.

- Endpoints are known only from a running server: they are the routes the module added while it started. "Not known" means the module is disabled or failed before its code ran. Without a server, this page still has these instructions and the module list from the modules folder.
- Without argus, any HTTP client gets the same: `curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/core/skill/<module>`.
- `argus: the server at ... runs an older argus that has no GET /core/skill...`: the server started before these routes existed. Restart it (ask first if you did not start it).
- `argus modules --json` gives each module's `description` without a server.

## Workflows

### See what runs and why something failed

1. `argus status --json`. If it exits 1 because no server answers, run `argus modules --json` for the plan without a server.
2. For each module with `state` `failed` (or `nextStart` `fails`), read `error`. Common ones:
   - `needs postgres, which is not enabled` / `needs redis, ...`: the store is off in the config. See "Edit the config by hand".
   - `needs module "<x>", which is missing`, `needs module "<x>", which is disabled` or `needs module "<x>", which failed`: install, enable or fix `<x>` first; this module follows it.
   - `needs module "<x>" <range>, which is <version>`: the module there is a version this one does not take. `argus update` (for installed modules) moves them to versions that fit.
   - `needs argus <range>, and this core is <version>`: the module is written for another version of the server.
   - `invalid settings: ...`: its settings in the config do not fit its settings schema (`argus skill <module>` lists them). See "Edit the config by hand".
   - `import failed: ...` or `start failed: ...` (its code threw while loading or starting), `did not finish starting within <n> ms` (it took longer than the config's `moduleTimeoutMs`): the module's own code failed. The server's log (JSON lines on its stdout; `argus logs` for a server from `argus start`) has a `module failed` line with the same `error` message, no stack.
3. If `pending` is not empty, the server is behind its config: a restart applies it.

### Turn a module off or on

1. `argus disable <module>` (or `enable`). Read the `on the next start:` lines: they list every module whose next start changes, including the modules that need this one and will now fail.
2. If a module you did not mean to touch is listed, undo with the opposite command.
3. The change applies on the next restart; the command's last lines say what applies it: `↻ restart needed to apply it: argus restart` (a server from `argus start`), a server started some other way that must be stopped and started again, or `○ the server is not running`. Restarting is the operator's call: ask before you restart a server you did not start.
4. With the setting `autoRestart` on (`argus settings autoRestart on`; off by default), `enable` and `disable` restart a server from `argus start` at once and print `autoRestart is on: restarting the background server`, then the new module table. Check `argus settings autoRestart` before you change a module on a server others use: with it on, the change is live at once.
5. After the restart, `argus status --json` must show an empty `pending`.

### Install, update or remove a module

A module may live in a git repository of its own (named `argus-<module>`). `argus install` clones it into the modules folder and records where it came from in the config (`"modules": { "<name>": { "source": "..." } }`); the core's git ignores what it installs.

- `argus install <source>`: `owner/repo` (GitHub, over ssh), a git URL, or a path, with `@<version>` (exactly that one, a tag `v<version>`: it is pinned), `@<range>` (`@^0.2`: the newest in it), `@<branch>` (follows the branch), or nothing (the newest version; with no version tag, or only prerelease ones, the head of the default branch). Versions are the repository's tags.
- It takes the newest version that breaks nothing: this core is one its `argus.core` takes, the modules it needs are there in versions it takes, and every module that needs it takes its version. A newer one that fails is skipped with a `! <version> not taken: <why>` line. When none fits, nothing is changed and it says why; a module it needs that is missing is named with the command that installs it.
- It then checks the module against the contract, as `argus check` does; one that breaks it is not installed, and the version there before stays.
- `argus install` alone installs every module the config has a `source` for and the modules folder lacks: a new machine, or a folder cleared.
- `argus update` moves every installed module to the newest version its source allows that breaks no module, moving two together when they work only in their new versions together. `argus update <module>` moves that one only. Each row says `updated to`, `up to date`, `stays at` with the reasons under it (`└ dep needs base ^0.1.0: 0.2.0 would break it`, `└ 0.3.0 is outside owner/repo@^0.2`), `pinned at` (a source with an exact version) or `has local changes`. `--dry-run` prints the same and changes nothing. Run it first when the operator asks what an update would do.
- `argus update` (without a module) also updates argus itself, the row `(argus)`: the core's own git checkout moves along the branch it follows when that branch is ahead, shown as version and commit (`0.2.3 9149c45`). It moves only when every enabled module that works now works with the new core, as it is or in a version it moves to at the same time; otherwise it `stays at` its version with the modules that hold it under it. It says `follows no branch: not updated` for a checkout of a commit or a tag, and `has local changes: not updated` for one with commits or changes of its own in the way. If a module breaks the contract after the move, the core and the modules go back and the command exits 1 (`... breaks the module contract (...): nothing was updated`).
- `argus update --json` (with or without `--dry-run`) prints `{ "dryRun": false, "changed": true, "core": { "now", "commit", "latest", "latestCommit", "result", "notes" } | null, "modules": [{ "name", "now", "latest", "to", "result", "notes" }] }` and never restarts the server. `result` is `update`, `current`, `held` (cannot take something newer: `notes` say why), `pinned`, `changed` or `missing`; `changed` at the top says whether anything moved (or would).
- `argus remove <module>` deletes a module installed with install and its config entry, its settings with it. It refuses while another module needs it (remove that one first), and when the module's folder has changes of its own (commit or discard them first).
- All three take a restart to apply (or restart at once with `autoRestart` on), as `enable` does. Installing a module runs its code in the server with the server's rights: install only from sources the operator trusts.

### Run, restart and stop the server

Prefer the background commands: they return, and they say whether the start worked.

- `argus start`: starts the server in the background and returns once it listens, printing `✓ started the server in the background (pid N)`, its address, its log file and the module table; exit 0. A start that fails exits 1 with the server's own reason, `argus: <reason>` (`cannot listen on <host:port>: address already in use` means something else listens there). It refuses when a server it started for this config still runs.
- `argus restart`: stops that server and starts it again: this is how an `enable` or `disable` takes effect. Then `argus status --json` must show an empty `pending`.
- `argus stop`: SIGTERM, then waits until the server has stopped cleanly; `○ no server started with argus start is running for this config` (exit 0) when there is none.
- `argus logs`: the last lines of its log (`-n <lines>`, default 40); `-f` keeps printing until interrupted, so do not run `-f` without a time limit. Piped or with `--json` the lines are the server's raw JSON lines.

The background server's files are in the config's `stateDir`: `server.pid` and `server.log` (the log of the start before is `server.log.1`). `argus status` shows the pid under `process`, and in JSON as `background` (`null` when the server was not started with `argus start`).

A running server can also be told over HTTP, with the token, by a client that has no shell on its machine: `GET /core/updates` (what `argus update --dry-run --json` found at the last check, with `available`, `checking`, `updating` and `last`), `POST /core/update` (runs `argus update`, then restarts the server when something moved) and `POST /core/restart` (restarts it in place: the same process id, however it was started). They are for the operator's clients; the same rule holds as for the commands: do not update or restart a server you did not start without asking.

`argus serve` runs the same server in the foreground instead, logging to its terminal until SIGINT or SIGTERM; `stop`, `restart` and `logs` do not see a server started that way. Stopping a server is the operator's call: ask before you stop or restart one you did not start.

### Edit the config by hand

For what argus does not change (stores, settings, the port), edit the JSON file, then run `argus modules` to check it: it reads the file exactly as the server will and exits 1, naming the problem, if the server would refuse it. Keys:

```json
{
  "listen": { "host": "127.0.0.1", "port": 7700 },
  "postgres": { "enabled": true, "url": "postgres://argus:argus@127.0.0.1:55432/argus" },
  "redis": { "enabled": true, "url": "redis://127.0.0.1:56379" },
  "modules": { "hello": { "settings": { "greeting": "hi" } }, "notes": { "enabled": false } }
}
```

The other keys: `stateDir` (the token, and `server.pid` and `server.log`; default `~/.local/state/argus-server`), `modulesDir` (default: `modules/` beside the core), `moduleTimeoutMs` (how long a module may take to start, default 10000), `shutdownTimeoutMs` (how long a stop may take, default 10000), `autoRestart` (read by argus only: set it with `argus settings`), and `modules.<name>.source` (where `argus install` took the module from: leave it to install, update and remove). Relative paths are taken from the config file's folder. Unknown keys are refused. Postgres and Redis come from `docker compose up -d --wait` in the repository.

### Call a module's API

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/hello/
```

Errors come in Fastify's shape, `{ "statusCode", "code", "error", "message" }`. `code` `ARGUS_UNAUTHORIZED` (401) is a missing or wrong token; `ARGUS_MODULE_FAILED` and `ARGUS_MODULE_DISABLED` (503) mean the module is not running: `argus status` says why.

### Write or change a module

The rules are `docs/module-contract.md` in the repository: read it before you write module code. In short: `package.json` with `description` (one sentence), `version` (semver), `argus.name`, `argus.core` (the core versions it works with, `^0.2.1`), `argus.needs.modules` as `{ "<module>": "<range>" }`; a `settings` schema export; `schema.description` on every route, `schema.agent` (`read` or `write`) on a route AI agents may call, and `examples` on body and answer schemas; and `MODULE.md`, written with the `argus-module-docs` skill (`.claude/skills/argus-module-docs/SKILL.md`).

Then run `argus check <module>`. It starts the modules of the config in its own process, listening nowhere, and lists errors (exit code 1: the module breaks the contract and will not load), warnings (`MODULE.md` missing or without a required section) and tips. `--json` gives `{ modulesDir, ok, modules: [{ name, version, errors, warnings, tips }], skipped }`; `skipped` names the modules the config disables, which a check of every module leaves out. A module reported as `not started (needs postgres, which is not enabled)` was not checked past its manifest; that is the config, not the module. When a store the config enables cannot be reached, nothing is checked: it exits 1 with `cannot start the modules to check them: ...`. Start the stores first (`docker compose up -d --wait` in the repository).

## Rules

- **The token is a secret.** Use it inline, as in `$(argus token)`. Do not print it, write it into files, commit it, or paste it into a chat or a log.
- `argus token` creates a token when there is none. Do not run it just to check whether a server has started; `argus status` answers that without creating anything.
- Change module switches with `argus enable` / `argus disable`, not by editing the file: they check the result and tell you what else changes.
- Install, update and remove modules with `argus install`, `argus update` and `argus remove`, not with git in the modules folder: they keep every module working and the config's record true.
- Do not stop or restart a server you did not start without asking.
