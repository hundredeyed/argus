---
name: argus-module-docs
description: "Writes or rewrites the MODULE.md of an Argus module, and brings its package.json description, route descriptions, settings schema and examples up to the module contract (docs/module-contract.md). Use when a module is created, after it changes, when argus check or the server warns that MODULE.md is missing, empty or lacks a section, or when asked to document a module. Trigger terms: MODULE.md, module docs, argus module, document the module, module contract, argus check."
---

# Writing an Argus module's MODULE.md

`MODULE.md` is the long description of a module, beside its `package.json`. A person reads it to decide whether to
use the module; an agent reads it (through `argus skill <module>` or `GET /core/skill/<module>`) before calling the
module. Both act on what it says, so it must be **true to the code**: every endpoint, function, setting, table and
key it names must exist as described. The contract is `docs/module-contract.md` in the repository; read its sections
3 to 7 first.

## Inputs

The module's folder: `modules/<name>/` unless you were given another. Work on that one module only.

## Steps

1. **Read the whole module.** `package.json`, `index.ts` and every file it imports, any existing `MODULE.md`. Note:
   - what the default export does when it starts (tables it creates, connections it opens, timers);
   - every route: method, path under `/api/<name>`, its schemas, what the handler does and changes;
   - the object it returns: each function, its parameters, what it returns, what it throws;
   - the settings it reads, and its exported `settings` schema if any;
   - the stores it uses (`app.pg`, `app.redis`), the Postgres schema and tables, the Redis keys;
   - the modules it calls through `app.modules`, and what happens when a store or one of them fails;
   - anything that reaches outside the process: files, child processes, network.
2. **When a server runs the module**, compare with what it reports: `argus skill <name> --json` (or `argus check
   <name>`). The endpoints there are the routes the module really added. If no server runs, the code is the source.
3. **Bring the manifest and code up to the contract** where they fall short, without changing behaviour:
   - `description` in `package.json`: one sentence, at most 200 characters, saying what the module does for its user.
   - every route's `schema.description`: what the endpoint does and what it changes, one or two sentences.
   - every route's `schema.agent`, left as the module's owner set it: name the routes open to AI agents (`read`,
     `write`) in `## Security`. Do not add or widen one yourself; suggest it in your report when a route an agent
     plainly needs, and cannot misuse, has none.
   - a `settings` schema export if the module takes settings and has none (keys with `description`, `default`,
     `examples`; `additionalProperties: false`), replacing hand-written checks of the same settings.
   - `examples` on body and answer schemas: real values that pass the schema.
   - `argus.updated` in `package.json`: today's date, `YYYY-MM-DD`.
   Do not change `version` for documentation alone. If you changed what the module does, say so in your report: that
   is a version change for its owner to decide.
4. **Write `MODULE.md`** with exactly these `##` sections, in this order, and no `#` title (the page's title is the
   module's name and version, added by whoever shows it). A section that does not apply gets one line saying so and
   why ("Not applicable: the module keeps nothing."), never an empty section and never a dropped one.

   - `## Purpose` (required): what the module is and what it is for, in a short paragraph. Lead with the user's goal,
     not the implementation.
   - `## Problem` (required): the problem it solves, who has it, and what one would do without the module.
   - `## Concepts`: the things it deals in (a note, a session, a task), their fields, and their states and how they
     change. Use the names the code and the endpoints use.
   - `## Examples` (required): real calls that work against a running server, each with what it answers:
     - `curl` for each endpoint worth showing, in the form
       `curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/<name>/...`, with `-X POST`,
       `-H 'content-type: application/json'` and `-d '...'` where needed; the body must pass the schema; show the
       answer in a `json` block.
     - for a WebSocket: how to connect (`ws://127.0.0.1:7700/api/<name>/...`; a browser passes the token as the
       subprotocol `argus-token.<token>` beside one more protocol) and an exchange of messages.
     - a call from another module: the `needs` entry it takes in `package.json`, and
       `const { <name> } = app.modules` followed by a call.
   - `## API for other modules`: each function of the returned object, as a signature in a `ts` block, then what it
     does, what it returns, what it throws or rejects with, and whether it touches a store.
   - `## Events`: what other modules can subscribe to, the shape of an event, and how to unsubscribe; or that it has
     none.
   - `## Settings`: what each setting is for and when to change it, with a config snippet
     (`"modules": { "<name>": { "settings": { ... } } }`). Types and defaults come from the schema; do not restate
     them as if this were their source, and do not contradict them.
   - `## Storage`: the Postgres schema and tables (columns that matter), the Redis keys and what they hold, files;
     when each is created; whether data outlives a restart.
   - `## Failure modes`: what happens when a store is down at start or later, when a needed module is not running,
     on bad input (the status codes); the limits (sizes, counts, time).
   - `## Security`: what it can reach outside its own tables and keys, what an authorised caller can make it do that
     is dangerous, and what it must not be given. "Nothing beyond its own tables" is a valid answer when true.
   - `## Not for`: when not to use it, and what to use instead if there is something.

   Style: plain, short sentences; present tense; no marketing words ("powerful", "seamless", "robust"); no claims the
   code does not back. Name concrete things: endpoint paths, function names, table names, setting keys, status codes.
   Code blocks get a language (`sh`, `json`, `ts`).
5. **Check your work.**
   - Every endpoint, function, setting, table and key you named exists, as you described it. Every route of the
     module appears in `## Examples` or is plainly covered by one shown there.
   - Run `npm run fmt` (it formats Markdown too), `npm run check` and `npm run lint` from the repository root, and fix
     what they report in files you changed.
   - Run `argus check <name>` (or `node cli/src/main.ts check <name>`): no errors, and no warning about `MODULE.md`.
     If the module needs a store that is not running, it reports that it was not started; that is not a problem
     with your work.
6. **Report** what you wrote and what you changed in the manifest and code, and anything in the code that looked
   wrong or undocumented but that you left alone.

## Do not

- Invent endpoints, functions, settings, behaviour or limits. If the code does not say, leave it out, or say in
  `## Failure modes` that it is not handled.
- Copy the schemas into the page as JSON: `argus skill` shows them already, with the descriptions you wrote.
- Write the token, a password, or a store URL with credentials into `MODULE.md`. Use `$(argus token)`.
- Change other modules, the core, or behaviour.
