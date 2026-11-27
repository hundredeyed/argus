## Purpose

`journal` keeps a record of the prompts sent to AI agents and of the answers they gave. Every prompt sent through the
`terminals` module (`terminal.send`) is recorded on its own; a client can also post prompts, and posts each answer as
it gets it. The journal stores the text with when it happened, its size, the agent, the
project, the terminal and any other metadata, and gives the entries back newest first, filtered, a page at a time.

## Problem

Whoever drives several agents (through herdr-core terminals or otherwise) loses track of what was asked, of whom, for
which project, and what came back. Terminal scrollback disappears, and every agent keeps its history in its own
format, if at all. Without this module each client would keep its own log files or its own database table.

The journal sees prompts that go through the Argus server: what is sent with `terminal.send` through the `terminals`
module. It does not see text a person types into a terminal, `hc send` run outside the server, or what an agent sends
to another agent through herdr-core directly. It does not read answers off the screen: the client posts them.

## Concepts

- **Entry**: one prompt or one answer. Its fields:
  - `id`: an integer Postgres gives it; ids rise in the order entries arrive.
  - `kind`: `prompt` or `response`.
  - `at`: when it was sent or received, as the client says (`at` in the body), else when the journal got it.
  - `createdAt`: when the journal got it.
  - `sizeBytes`, `sizeChars`: the size of `content` in UTF-8 bytes and in characters (code points), counted by
    Postgres.
  - `content`: the text, 1 to 1,000,000 characters.
  - `agent`, `project`, `terminal`: labels, 1 to 200 characters each, or `null`.
  - `replyTo`: for a response, the `id` of the prompt it answers, or `null`.
  - `meta`: any other JSON object, `{}` when none was given.
- **Recorded send**: a prompt the journal took from a `terminal.send`. `content` is the `text` sent, `terminal` the
  terminal's address (`t7`, `box/t7`) even when the send named it by name, `agent` and `project` the terminal's labels
  of those names (set with `terminal.run` or `terminal.label`), and `meta` is `{ "via": "terminal.send", "turn": N }`,
  `turn` being herdr-core's turn the text went in on.
- **Recorded conversation**: the journal records the conversations of the ACP agents of `terminals` (`agent.*`)
  itself, each turn when it ends: the prompt (and any prompt sent into the turn while it ran) as a prompt, each of the
  agent's own answers as a response to the prompt before it. `agent` is the agent's name, `project` the last part of
  its folder, `terminal` its terminal, and `meta` is `{ "via": "agent", "session": <the agent's id>, "index": <the
  entry's index in the conversation>, "kind": "claude", "cwd": ..., "on": <its machine, when not here> }`. Tool calls
  and subagents' words are not recorded; a prompt of pictures alone is recorded as `[2 attached]`. A turn still on is
  recorded when it ends. Conversations already there when the journal starts (agents herdr-core kept) are recorded
  then; `session` and `index` keep an entry from being recorded twice.
- **Session**: one recorded conversation, named by the agent's id. `GET /api/journal/sessions` lists them, the latest
  first, each `{ session, agent, project, kind, cwd, startedAt, updatedAt, prompts, entries, first }` (`first`: the
  start of its first prompt), filtered by `query` (words in any entry or in the agent's name, any case) and
  `project`; `GET /api/journal/entries?session=<id>` gives its entries. A session stays after its agent is forgotten
  (`agent.rm`).
- An entry never changes once added, and nothing deletes it: there is no edit and no delete endpoint.
- **Prompt and responses**: a response names its prompt with `replyTo`. A prompt may have any number of responses; a
  response cannot answer another response.
- **Page**: `GET /api/journal/entries` answers `{ entries, next }`, newest first. `next` is the `before` to pass for
  the next page, `null` on the last one.

## Examples

A client that sends every prompt through the Argus server does three things:

1. Labels each terminal once, with `agent` and `project`: in `terminal.run` (`labels`) or with `terminal.label`.
   Without them the recorded prompts have no agent and no project.
2. Sends each prompt with `POST /api/terminals/terminal.send`, and nothing more: the journal records it before the
   send answers. It does not also post the prompt to `POST /api/journal/prompts`, which would record it twice; that
   endpoint is for prompts that do not go through `terminal.send`.
3. Posts each answer of the agent to `POST /api/journal/responses`. The answer of `terminal.send` is herdr-core's
   and does not carry the journal's id, so the `replyTo` is the id of the terminal's latest prompt, from
   `GET /api/journal/entries?terminal=<address>&kind=prompt&limit=1`. That prompt is there by then, since it is
   recorded before the send answers.

Send a prompt to an agent through `terminals`, with the terminal labelled first so the record carries agent and project:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"t7","labels":{"agent":"reviewer","project":"argus"}}' http://127.0.0.1:7700/api/terminals/terminal.label
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"t7","text":"Review src/auth.ts for error paths."}' http://127.0.0.1:7700/api/terminals/terminal.send
```

The journal has recorded it when the send answers. Its id, for the answer's `replyTo`, is that of the terminal's
latest prompt:

```sh
curl -s -H "Authorization: Bearer $(argus token)" \
  'http://127.0.0.1:7700/api/journal/entries?terminal=t7&kind=prompt&limit=1'
```

```json
{
  "entries": [
    {
      "id": 41,
      "kind": "prompt",
      "at": "2026-11-24T18:02:11.512Z",
      "createdAt": "2026-11-24T18:02:11.512Z",
      "sizeBytes": 35,
      "sizeChars": 35,
      "content": "Review src/auth.ts for error paths.",
      "agent": "reviewer",
      "project": "argus",
      "terminal": "t7",
      "replyTo": null,
      "meta": { "via": "terminal.send", "turn": 12 }
    }
  ],
  "next": 41
}
```

Record a prompt sent some other way:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"content":"Review src/auth.ts for error paths.","agent":"reviewer","project":"argus","terminal":"t7","meta":{"model":"claude-opus-5-5"}}' \
  http://127.0.0.1:7700/api/journal/prompts
```

```json
{
  "id": 41,
  "kind": "prompt",
  "at": "2026-11-24T18:02:11.512Z",
  "createdAt": "2026-11-24T18:02:11.512Z",
  "sizeBytes": 35,
  "sizeChars": 35,
  "content": "Review src/auth.ts for error paths.",
  "agent": "reviewer",
  "project": "argus",
  "terminal": "t7",
  "replyTo": null,
  "meta": { "model": "claude-opus-5-5" }
}
```

Record the agent's answer to it:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"content":"Two error paths are not handled.","replyTo":41,"agent":"reviewer","project":"argus"}' \
  http://127.0.0.1:7700/api/journal/responses
```

```json
{
  "id": 42,
  "kind": "response",
  "at": "2026-11-24T18:03:40.101Z",
  "createdAt": "2026-11-24T18:03:40.101Z",
  "sizeBytes": 32,
  "sizeChars": 32,
  "content": "Two error paths are not handled.",
  "agent": "reviewer",
  "project": "argus",
  "terminal": null,
  "replyTo": 41,
  "meta": {}
}
```

A prompt with its answers:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/journal/entries/41
```

```json
{
  "id": 41,
  "kind": "prompt",
  "content": "Review src/auth.ts for error paths.",
  "replyTo": null,
  "responses": [{ "id": 42, "kind": "response", "content": "Two error paths are not handled.", "replyTo": 41 }]
}
```

(The other fields of each entry are left out here; the answer has them all.)

The prompts of one project and agent since a time, two at a time:

```sh
curl -s -H "Authorization: Bearer $(argus token)" \
  'http://127.0.0.1:7700/api/journal/entries?kind=prompt&project=argus&agent=reviewer&since=2026-11-24T00:00:00Z&limit=2'
```

```json
{ "entries": [{ "id": 45, "kind": "prompt" }, { "id": 41, "kind": "prompt" }], "next": 41 }
```

The next page passes `before=41`. The filters are `kind`, `agent`, `project`, `terminal`, `replyTo` (the responses
to one prompt), `since` (at or after) and `until` (before), all optional and combined with "and".

From another module, with `"argus": { "needs": { "modules": { "journal": "^0.1.0" } } }` in its `package.json`:

```ts
const { journal } = app.modules
const prompt = await journal.addPrompt({ content: 'Run the tests.', agent: 'builder', project: 'argus' })
await journal.addResponse({ content: 'All 412 tests pass.', replyTo: prompt.id, agent: 'builder' })
```

## API for other modules

```ts
addPrompt(prompt: { content: string; at?: string; agent?: string; project?: string; terminal?: string; meta?: Record<string, unknown> }): Promise<Entry>
```

Stores a prompt and resolves to the new entry. The input is not checked against the route's schema: the caller keeps
to it. Rejects with the Postgres error when the insert fails.

```ts
addResponse(response: { content: string; replyTo?: number; at?: string; agent?: string; project?: string; terminal?: string; meta?: Record<string, unknown> }): Promise<Entry>
```

Stores a response. With `replyTo`, rejects with an error carrying `statusCode` 404 and `code` `JOURNAL_NOT_FOUND`
when no entry has that id, or `statusCode` 400 and `code` `JOURNAL_NOT_A_PROMPT` when it is a response.

```ts
list(query?: { kind?: 'prompt' | 'response'; agent?: string; project?: string; terminal?: string; replyTo?: number; session?: string; since?: string; until?: string; limit?: number; before?: number }): Promise<{ entries: Entry[]; next: number | null }>
```

What `GET /api/journal/entries` answers. `limit` defaults to 50 and is cut to 500.

```ts
get(id: number): Promise<(Entry & { responses?: Entry[] }) | null>
```

One entry, a prompt with its `responses` oldest first; `null` when there is none.

```ts
sessions(query?: { query?: string; project?: string; limit?: number }): Promise<Session[]>
```

What `GET /api/journal/sessions` answers in `sessions`. `limit` defaults to 100 and is cut to 500.

All five use Postgres.

The module also listens to `terminals`: through its `onCall()`, for the sends it records, and through
`agents.subscribe()`, for the agents' conversations; it adds nothing else to the API for that.

## Events

Not applicable: the journal publishes no events. Read new entries with `list()` or `GET /api/journal/entries`.

## Settings

Not applicable: the module takes no settings.

## Storage

Postgres, schema `journal`, created at the module's start if missing (under an advisory lock, so two servers starting
at once do not race):

- `journal.entries`: `id` (bigserial), `kind`, `at`, `created_at`, `size_bytes`, `size_chars`, `content`, `agent`,
  `project`, `terminal`, `reply_to` (references `journal.entries (id)`), `meta` (jsonb).
- Indexes on `(at desc, id desc)`, `reply_to`, `(agent, at desc)`, `(project, at desc)` and
  `(meta->>'session', id)`.

Entries outlive restarts. The module never deletes anything; to clear the journal, drop the schema `journal` and
restart.

## Failure modes

- Postgres not enabled in the config: the module does not start, and its prefix answers 503 `ARGUS_MODULE_FAILED`.
- Postgres down at start: the server refuses to start, as for any enabled store.
- `terminals` disabled or failed: the journal does not start either (it needs it), and answers 503. Without herdr-core
  `terminals` still runs, and so does the journal.
- A `terminal.send` that herdr-core refused is not recorded. A send whose record fails (Postgres lost) still goes
  through: `terminals` logs `a listener of terminals calls failed`, and that prompt is missing from the journal. When
  herdr-core cannot answer `terminal.get` for the terminal, the record keeps the terminal as the send named it and has
  no agent or project.
- Each recorded send costs a `terminal.get` and an insert before the sender gets its answer.
- Postgres lost after start: every endpoint answers 500 `internal error` until it is back; nothing is queued, so a
  prompt posted meanwhile is not recorded.
- Bad input: 400 from Fastify for a missing or empty `content`, a label over 200 characters, an `at`, `since` or
  `until` that is not an ISO 8601 date-time, a `limit` over 500. Fields the schema does not name are dropped, not
  refused.
- `replyTo` naming no entry: 404 `JOURNAL_NOT_FOUND`; naming a response: 400 `JOURNAL_NOT_A_PROMPT`.
- `GET /api/journal/entries/:id` with no such entry: 404 `JOURNAL_NOT_FOUND`.
- Limits: `content` up to 1,000,000 characters, but the server's request body limit (1 MiB) comes first; `meta` is
  not limited beyond that.

## Security

The module reaches its own schema in Postgres, and herdr-core only through `terminals`, with `terminal.get` (read only). Whoever holds the access token can read every prompt
and answer ever recorded, and add entries with any `at`, `agent` or `project`: the journal trusts what it is told.
Prompts often carry secrets pasted into them; they are stored as sent, unencrypted, so the database deserves the same
care as the prompts.

## Not for

- Answers read off a terminal's screen: the client posts the answers it has.
- Prompts that do not go through the Argus server: post them with `POST /api/journal/prompts`.
- Full-text search or analytics: filter by labels and time here, and query `journal.entries` directly for more.
- Logs of the server or of modules: those go to the server's log.
