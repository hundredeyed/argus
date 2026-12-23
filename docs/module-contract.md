# The Argus module contract

This is what a module must be and do, for the Argus server 0.2.0 and later. It is the one place these rules are written;
the README's "Writing a module" shows them at work, and `argus check` tests a module against them.

**MUST** is a rule the core enforces, or one whose breach is a bug. **SHOULD** is the expected way, with room for a
stated reason. What the core does on a breach is in [What the core checks](#what-the-core-checks).

## 1. Layout

A module is a folder in the modules folder (by default `modules/` beside the core):

```
modules/notes/
  package.json   the manifest: who the module is and what it needs
  index.ts       the code (index.js when there is no index.ts)
  MODULE.md      the long description, for people and agents
```

Anything else in the folder is the module's own. The folder's name does not matter; `argus.name` does.

## 2. The manifest: package.json

| Field                 | Required | Meaning                                                                                                                                    |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `description`         | MUST     | What the module does, in one sentence of at most 200 characters. The long description is `MODULE.md`.                                      |
| `version`             | MUST     | The module's version, semver (`0.2.0`). See [Versions](#8-versions).                                                                       |
| `argus.name`          | MUST     | `[a-z][a-z0-9-]*`, unique, not `all` (`argus skill all` means every module). The URL prefix (`/api/<name>/`) and the key in `app.modules`. |
| `argus.core`          | MUST     | The core versions the module works with, a semver range (`^0.2.0`).                                                                        |
| `argus.needs.modules` | —        | Each module it calls, with the versions of it that it works with: `{ "hello": "^0.2.0" }`.                                                 |
| `argus.needs.stores`  | —        | `postgres` and/or `redis`, when the module cannot work without them.                                                                       |
| `argus.updated`       | —        | When the module last changed, `YYYY-MM-DD`.                                                                                                |
| `dependencies`        | —        | npm packages the module imports that the core does not provide, with their versions.                                                       |
| `author`              | —        | npm's own field: `{ "name": "...", "email": "..." }`, or `"Name <email>"`.                                                                 |
| `repository`          | —        | npm's own field: `{ "type": "git", "url": "...", "directory": "modules/<name>" }`, or a URL.                                               |

`"type": "module"` and `"private": true` are expected, as in every module here.

```json
{
  "name": "argus-module-notes",
  "version": "0.2.0",
  "description": "Notes kept in Postgres, with add() and list() for other modules.",
  "author": { "name": "Ada Lovelace", "email": "ada@example.com" },
  "repository": { "type": "git", "url": "https://github.com/hundredeyed/argus", "directory": "modules/notes" },
  "private": true,
  "type": "module",
  "dependencies": {},
  "argus": {
    "name": "notes",
    "core": "^0.2.0",
    "updated": "2026-11-24",
    "needs": { "modules": { "hello": "^0.2.0" }, "stores": ["postgres"] }
  }
}
```

The smallest manifest:

```json
{
  "name": "argus-module-hello",
  "version": "0.2.0",
  "description": "A greeting over HTTP and an echo over WebSocket, and greet() for other modules.",
  "private": true,
  "type": "module",
  "argus": { "name": "hello", "core": "^0.2.0" }
}
```

## 3. The code

- The default export MUST be an async function `(app, settings)`: an ordinary Fastify plugin, run in the module's own
  scope under `/api/<name>`. A callback-style plugin `(app, opts, done)` is refused.
- What it returns is the module's API for other modules: an object, or nothing. It MUST be described in `MODULE.md`
  ("API for other modules"), and its type SHOULD be added to `ArgusModules` by declaration merging, so callers get it
  typed (`declare module 'argus' { interface ArgusModules { notes: NotesApi } }`).
- It MAY call only the modules in `argus.needs.modules`, through `app.modules`; no other module is there.
- It imports from `argus` with `import type` only. The one core package it imports at runtime is
  `@fastify/type-provider-typebox`.
- It MUST finish starting within the config's `moduleTimeoutMs`, and SHOULD close what it opened in an `onClose`
  hook.
- A store that is only nice to have is not in `needs.stores`: the module checks `app.hasDecorator('pg')` or
  `app.hasDecorator('redis')`.
- It MAY call any route of the server from inside it with `app.argus.inject(options)` (core 0.2.2 and later):
  Fastify's `inject`, with the access token put on the request by the core, which the module never sees. The call
  is the operator's: a module that serves other callers (AI agents) uses it only for what it decided they may reach.
  A call made while the modules start waits until all of them have started or failed (core 0.2.5 and later), so a
  module MUST NOT await one in its start function: it would wait for itself until `moduleTimeoutMs`.

## 4. Settings

A module that takes settings SHOULD export their schema as `settings`, a TypeBox object:

```ts
export const settings = Type.Object(
  {
    greeting: Type.String({
      minLength: 1,
      maxLength: 100,
      default: 'hello',
      description: 'The word greet() puts before a name.',
      examples: ['hi'],
    }),
  },
  { additionalProperties: false },
)

const hello: ArgusModule<HelloApi, Static<typeof settings>> = async (app, { greeting }) => { ... }
```

- The core checks `modules.<name>.settings` from the config against it before the module runs, and fills in the
  defaults. Settings that do not fit fail the module: `invalid settings: "greeting" must be string`. The module needs
  no checks of its own.
- Each key SHOULD have a `description`, a `default` where one makes sense, and `examples`.
- The schema SHOULD set `additionalProperties: false`, so a misspelt key is refused rather than ignored.
- A module without the export gets its settings as they are and MUST check them itself.

## 5. Endpoints

- Every route MUST have `schema.description`: what the endpoint does and what it changes, in a sentence or two. For a
  WebSocket, also what goes over it.
- Every route SHOULD declare what it takes (`params`, `querystring`, `headers`, `body`) and a `response` schema for
  each status it answers, written with TypeBox. Request objects set `additionalProperties: false`; request strings and
  arrays have upper bounds.
- Body and answer schemas SHOULD carry `examples`: a real value that passes the schema. They are shown with the
  endpoint, so a reader can call it without guessing.
- A route MAY say that AI agents may call it, with `schema.agent` (core 0.2.1 and later): `'read'` when it only reads,
  `'write'` when it changes something. Without it, no agent may call the route: an agent reaches only what is marked,
  through a gateway that checks the agent's level on the module (`read` reaches routes marked `read`; `write` reaches
  both). The method does not decide it (a `POST` may only read), the route does. Mark only what an agent needs and
  cannot misuse: not what runs code, reads or writes arbitrary files, shows secrets, changes infrastructure, or acts
  on other agents. A WebSocket route takes no `agent`: an agent cannot hold one.
- Errors come in Fastify's shape, `{ statusCode, code, error, message }`: throw an error with a `statusCode` for a 4xx.
- Logs carry values as fields and a constant message; never log request headers (the token is in them).

```ts
app.post(
  '/',
  {
    schema: {
      description: 'Adds a note and answers it with its id.',
      agent: 'write',
      body: AddNoteBody,
      response: { 201: Note },
    },
  },
  async (request, reply) => { ... },
)
```

## 6. Stores

By convention a module keeps its tables in a Postgres schema named after it (`-` becomes `_`) and its Redis keys under
`<name>:`. It creates what it needs when it starts, so that two servers starting at once do not collide (see
`modules/notes`: the statements run in one transaction under an advisory lock).

## 7. MODULE.md

The long description. It is for a person deciding whether to use the module and for an agent about to call it, and
it is written with the **`argus-module-docs` skill** (`.claude/skills/argus-module-docs/SKILL.md`), which reads the
module's code and writes it in this shape. Write it again with the skill when the module changes.

The sections, as `##` headings in this order, under no `#` title (the title is the module's name and version):

| Section                    | Required | What it says                                                                              |
| -------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `## Purpose`               | MUST     | What the module is and what it is for.                                                    |
| `## Problem`               | MUST     | The problem it solves, and what one would do without it.                                  |
| `## Concepts`              | SHOULD   | The things it deals in, their states and how they change.                                 |
| `## Examples`              | MUST     | Real calls: `curl` with bodies and answers, and calls from another module.                |
| `## API for other modules` | SHOULD   | Each function it returns: signature, what it does, what it throws.                        |
| `## Events`                | SHOULD   | What it lets other modules subscribe to, and how to stop.                                 |
| `## Settings`              | SHOULD   | What each setting is for, and when to change it. Types and defaults come from the schema. |
| `## Storage`               | SHOULD   | What it keeps where: Postgres schema and tables, Redis keys, files.                       |
| `## Failure modes`         | SHOULD   | What happens when a store or a needed module is gone; limits.                             |
| `## Security`              | SHOULD   | What it can reach (files, processes, network) and what it can do that is dangerous.       |
| `## Not for`               | SHOULD   | When not to use it.                                                                       |

A section that does not apply says so in one line ("Not applicable: the module keeps nothing."), rather than being
left out, so a reader knows it was considered.

A module without `MODULE.md` still loads, with a warning; the file MUST be there, even empty, before the module is
done.

## 8. Versions

- `version` follows semver. A change that breaks a caller (an endpoint removed or changed incompatibly, a function of
  the API changed, a setting renamed) is a major version; a new endpoint, function or setting is a minor one; a fix is
  a patch. Before 1.0.0, the minor version plays the part of the major one, as semver's `^` ranges read it.
- `argus.core` names the core versions the module was written for. A core outside that range refuses the module:
  `needs argus ^0.3.0, and this core is 0.2.0`.
- Each range in `argus.needs.modules` is checked the same way against the version of the module it names:
  `needs module "hello" ^0.3.0, which is 0.2.0`.
- `argus.updated` is changed with the module, by hand or by the skill.

## What the core checks

When the server starts, before any module code runs:

| Check                                                                   | On a breach      |
| ----------------------------------------------------------------------- | ---------------- |
| `description`: present, at most 200 characters                          | the module fails |
| `version`: semver                                                       | the module fails |
| `argus.name`, `argus.core`, `argus.needs`, `argus.updated`: their shape | the module fails |
| this core is in `argus.core`                                            | the module fails |
| each needed module is there, running, and in its range                  | the module fails |
| each needed store is enabled                                            | the module fails |
| `author`, `repository`: their shape                                     | a warning        |
| `MODULE.md` is there                                                    | a warning        |

When the module starts:

| Check                                                                         | On a breach                               |
| ----------------------------------------------------------------------------- | ----------------------------------------- |
| the settings fit the exported `settings` schema                               | the module fails: `invalid settings: ...` |
| every route has `schema.description`                                          | the module fails, naming the route        |
| a route's `schema.agent` is `read`, `write` or absent, and not on a WebSocket | the module fails, naming the route        |
| the default export is an async function, the return an object or nothing      | the module fails                          |

A module that fails never stops the server or another module. Warnings are logged (`"msg":"module warning"`) and
listed in `/core/status` and `/core/skill/<module>`.

`argus check [<module>]` starts the modules of the config in its own process, listening nowhere, and reports each
module's errors (exit code 1), warnings (including the `MODULE.md` sections it lacks) and tips (a missing settings
schema, a body or answer schema without `examples`). A module the config disables is left out, as it never runs; named, it gets its manifest checked.

## Where it shows

`GET /core/skill/<module>` and `argus skill <module>` show everything above to the module's callers: the manifest
fields, `MODULE.md`, the settings schema, and each endpoint with its description, schemas and examples.
