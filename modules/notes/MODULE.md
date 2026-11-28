## Purpose

`notes` keeps short text notes: you add a note, and you list them all, oldest first. Other modules can do the same
through `add()` and `list()`. It is also the worked example of a module that uses the stores: its notes are in
Postgres, it counts them in Redis when Redis is there, and it calls the `hello` module.

## Problem

A person or an agent working through the Argus server sometimes needs to write something down and read it back later, from
`curl`, a script or another module, and have it survive a restart. Without this module each caller would open its own
Postgres connection and keep its own table, or write to files of its own.

A module author has a second problem: how to use Postgres and Redis, and call another module, the way the module
contract expects. This module is the example to copy for that.

## Concepts

- **Note**: `{ id, text }`. `id` is an integer that Postgres gives the note when it is added; ids rise in the order
  the notes were added, and may have gaps. `text` is the note, 1 to 10,000 characters when it comes through the
  endpoint. A note never changes once added, and nothing deletes it: there is no edit and no delete.
- **Count**: how many notes were added while Redis was there. It is shown as `count` by `GET /api/notes/` only when
  Redis is enabled. It is not the number of notes in the table: a note added while Redis was off, or while Redis
  failed, is not counted.

## Examples

Add a note:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"text":"buy milk"}' http://127.0.0.1:7700/api/notes/
```

```json
{ "id": 1, "text": "buy milk" }
```

List the notes, oldest first:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/notes/
```

With Redis enabled:

```json
{ "notes": [{ "id": 1, "text": "buy milk" }], "count": 1 }
```

Without Redis there is no `count`:

```json
{ "notes": [{ "id": 1, "text": "buy milk" }] }
```

Get a greeting from the `hello` module, through notes:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/notes/greet
```

```json
{ "message": "hello, notes" }
```

A body that does not fit is refused, in Fastify's shape:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"text":""}' http://127.0.0.1:7700/api/notes/
```

```json
{
  "statusCode": 400,
  "code": "FST_ERR_VALIDATION",
  "error": "Bad Request",
  "message": "body/text must NOT have fewer than 1 characters"
}
```

From another module: name `notes` in its `package.json`,

```json
{ "argus": { "name": "todo", "core": "^0.2.0", "needs": { "modules": { "notes": "^0.2.0" } } } }
```

then call it through `app.modules`:

```ts
const { notes } = app.modules
const note = await notes.add('buy milk') // { id: 1, text: 'buy milk' }
const all = await notes.list() // [{ id: 1, text: 'buy milk' }]
```

## API for other modules

```ts
add(text: string): Promise<Note> // Note is { id: number; text: string }
```

Inserts a note into `notes.notes` and resolves with it, with its new `id`. When Redis is there it then adds one to
`notes:count`; a Redis failure there is logged (`note saved but not counted`) and does not fail the call. It does not
check `text` the way the endpoint does: an empty string or one longer than 10,000 characters is saved as it is. It
rejects with the Postgres error when the insert fails.

```ts
list(): Promise<Note[]>
```

Resolves with every note, ordered by `id` (oldest first), with no limit. It reads only Postgres and never the count.
It rejects with the Postgres error when the query fails.

The type is `NotesApi`, exported from `modules/notes/index.ts` with `Note`, and added to `ArgusModules`, so
`app.modules.notes` is typed.

## Events

Not applicable: the module offers nothing to subscribe to. A caller that wants new notes calls `list()` again.

## Settings

Not applicable: the module takes no settings. The greeting `GET /api/notes/greet` answers with comes from the `hello`
module's `greeting` setting:

```json
{ "modules": { "hello": { "settings": { "greeting": "hi" } } } }
```

With that, the answer is `{ "message": "hi, notes" }`.

## Storage

- **Postgres** (required): the schema `notes` and the table `notes.notes`, with `id bigserial primary key` and
  `text text not null`. Both are created when the module starts, if they are not there, in one transaction under an
  advisory lock (`pg_advisory_xact_lock(hashtext('notes'))`), so two servers starting at once do not collide. The notes
  outlive a restart; nothing in the module deletes them.
- **Redis** (used only when enabled in the config): the key `notes:count`, an integer raised by `INCR` for each note
  added. It lasts as long as Redis keeps its data. `GET /api/notes/` leaves `count` out when the key holds something
  that is not an integer.
- No files.

## Failure modes

- **Postgres not enabled**: the module fails at start (`needs postgres, which is not enabled`), and every path under
  `/api/notes/` answers 503 with the code `ARGUS_MODULE_FAILED`. The server and the other modules keep running.
- **Postgres or Redis enabled but not reachable at start**: the server itself refuses to start; that is the core's
  rule for every enabled store.
- **Postgres lost after start**: `POST /api/notes/` and `GET /api/notes/` answer 500 with the message
  `internal error`, and `add()` and `list()` reject; a new connection is given up after 5 s. The error is in the
  log.
- **Redis lost after start**: adding still works once the Redis client gives up on the `INCR`, and the note is saved
  but not counted (logged as `note saved but not counted`). `GET /api/notes/` is not protected the same way: it
  answers 500 once the Redis client gives up on the `GET` of the count, so the list cannot be read until Redis is
  back.
- **`hello` missing, disabled or failed**: notes does not start (`needs module "hello", which ...`), and its paths
  answer 503 with `ARGUS_MODULE_FAILED`.
- **Bad input**: no token answers 401 (`ARGUS_UNAUTHORIZED`). A body without `text`, with an empty `text`, with more
  than 10,000 characters, or that is not a JSON object answers 400 (`FST_ERR_VALIDATION`); invalid JSON answers 400
  (`FST_ERR_CTP_INVALID_JSON_BODY`). A body sent without a content type, or with one other than `application/json` or
  `text/plain` (curl's `-d` alone sends `application/x-www-form-urlencoded`), answers 415
  (`FST_ERR_CTP_INVALID_MEDIA_TYPE`); a `text/plain` body is not a JSON object and answers 400. Properties other than `text` are dropped, not refused, and a number given as
  `text` is saved as a string: that is how the core's validator is set.
- **Limits**: a note through the endpoint is at most 10,000 characters. There is no limit on the number of notes, and
  `GET /api/notes/` and `list()` return all of them in one answer, with no paging.

## Security

It reaches only its own Postgres schema `notes`, its Redis key `notes:count`, and `greet()` of the `hello` module. It
reads no files, starts no processes and makes no network calls of its own. Any caller with the token can add notes
without limit, which fills the table, and read every note. Do not write secrets in a note: every holder of the token,
and every module that declares `notes`, can read it back.

AI agents (through the gateway that gives them the routes marked `schema.agent`) may call `GET /api/notes` (`read`)
and `POST /api/notes` (`write`), as their level on the module allows; `GET /api/notes/greet` is not open to them.

## Not for

- Data that must be changed or deleted: there is no edit and no delete.
- Large or structured data, or many notes read a few at a time: `list()` returns every note at once.
- Data that must stay private from other callers: there are no owners and no permissions beyond the one token.
- An exact count of notes: `count` misses notes added while Redis was off; use the length of `notes` instead.
