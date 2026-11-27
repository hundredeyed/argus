// The journal: prompts sent to AI agents and the answers they gave, kept in Postgres. A client records each prompt as
// it sends it and each answer as it gets it; the journal keeps when, how big, what, and who for which project, and
// gives them back, filtered and newest first.
import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

const MAX_CONTENT = 1_000_000 // characters; the server's 1 MiB body limit comes first for most text
const MAX_PAGE = 500

const Label = (description: string, example: string) =>
  Type.Optional(Type.String({ minLength: 1, maxLength: 200, description, examples: [example] }))

const fields = {
  content: Type.String({ minLength: 1, maxLength: MAX_CONTENT, description: 'The text itself.' }),
  at: Type.Optional(
    Type.String({
      format: 'date-time',
      description: 'When it was sent or received, ISO 8601; default: when the journal got it.',
    }),
  ),
  agent: Label('The agent: its name or role.', 'reviewer'),
  project: Label('The project it was for.', 'argus'),
  terminal: Label('The terminal it went through, as herdr-core names it.', 't7'),
  meta: Type.Optional(
    Type.Record(Type.String({ maxLength: 200 }), Type.Unknown(), {
      description: 'Anything else to keep with it, as JSON.',
      examples: [{ model: 'claude-opus-5-5', session: 'a1b2' }],
    }),
  ),
}

const NewPrompt = Type.Object(fields, {
  additionalProperties: false,
  examples: [{ content: 'Review src/auth.ts for error paths.', agent: 'reviewer', project: 'argus', terminal: 't7' }],
})

const NewResponse = Type.Object(
  {
    ...fields,
    replyTo: Type.Optional(
      Type.Integer({ minimum: 1, description: 'The id of the prompt it answers.', examples: [41] }),
    ),
  },
  {
    additionalProperties: false,
    examples: [{ content: 'Two error paths are not handled: ...', replyTo: 41, agent: 'reviewer', project: 'argus' }],
  },
)

const entryExample = {
  id: 41,
  kind: 'prompt',
  at: '2026-11-24T18:02:11.512Z',
  createdAt: '2026-11-24T18:02:11.530Z',
  sizeBytes: 35,
  sizeChars: 35,
  content: 'Review src/auth.ts for error paths.',
  agent: 'reviewer',
  project: 'argus',
  terminal: 't7',
  replyTo: null,
  meta: {},
}

const Entry = Type.Object(
  {
    id: Type.Integer(),
    kind: Type.Union([Type.Literal('prompt'), Type.Literal('response')]),
    at: Type.String({ description: 'When it was sent or received.' }),
    createdAt: Type.String({ description: 'When the journal got it.' }),
    sizeBytes: Type.Integer({ description: 'Its size in UTF-8 bytes.' }),
    sizeChars: Type.Integer({ description: 'Its length in characters (code points).' }),
    content: Type.String(),
    agent: Type.Union([Type.String(), Type.Null()]),
    project: Type.Union([Type.String(), Type.Null()]),
    terminal: Type.Union([Type.String(), Type.Null()]),
    replyTo: Type.Union([Type.Integer(), Type.Null()], { description: 'For a response: the prompt it answers.' }),
    meta: Type.Record(Type.String(), Type.Unknown()),
  },
  { examples: [entryExample] },
)

export type Entry = Static<typeof Entry>

const EntryWithResponses = Type.Object(
  {
    ...Entry.properties,
    responses: Type.Optional(Type.Array(Entry, { description: "A prompt's answers, oldest first." })),
  },
  {
    examples: [
      {
        ...entryExample,
        responses: [
          { ...entryExample, id: 42, kind: 'response', content: 'Two error paths are not handled: ...', replyTo: 41 },
        ],
      },
    ],
  },
)

const Query = Type.Object(
  {
    kind: Type.Optional(Type.Union([Type.Literal('prompt'), Type.Literal('response')])),
    agent: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    project: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    terminal: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    replyTo: Type.Optional(Type.Integer({ minimum: 1, description: 'Only the responses to this prompt.' })),
    session: Type.Optional(
      Type.String({ minLength: 1, maxLength: 200, description: 'Only the entries of this session (see /sessions).' }),
    ),
    since: Type.Optional(Type.String({ format: 'date-time', description: 'Only entries at or after this time.' })),
    until: Type.Optional(Type.String({ format: 'date-time', description: 'Only entries before this time.' })),
    limit: Type.Integer({ minimum: 1, maximum: MAX_PAGE, default: 50, description: 'How many, at most.' }),
    before: Type.Optional(Type.Integer({ minimum: 1, description: 'The next page: the `next` of the page before.' })),
  },
  { additionalProperties: false },
)

const Page = Type.Object(
  {
    entries: Type.Array(Entry, { description: 'Newest first.' }),
    next: Type.Union([Type.Integer(), Type.Null()], {
      description: 'Pass as `before` for the next page; null on the last one.',
    }),
  },
  { examples: [{ entries: [entryExample], next: null }] },
)

const Id = Type.Object({ id: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })

const sessionExample = {
  session: 'a1b2c3d4',
  agent: 'reviewer',
  project: 'argus',
  kind: 'claude',
  cwd: '/home/me/argus',
  startedAt: '2026-11-24T18:02:11.512Z',
  updatedAt: '2026-11-24T18:40:02.100Z',
  prompts: 3,
  entries: 7,
  first: 'Review src/auth.ts for error paths.',
}

const Session = Type.Object(
  {
    session: Type.String({ description: 'The ACP agent it was with: its id, as agent.start answered it.' }),
    agent: Type.Union([Type.String(), Type.Null()], { description: "The agent's name, as last recorded." }),
    project: Type.Union([Type.String(), Type.Null()]),
    kind: Type.Union([Type.String(), Type.Null()], { description: 'claude, codex, ...' }),
    cwd: Type.Union([Type.String(), Type.Null()]),
    startedAt: Type.String({ description: 'When its first entry was recorded.' }),
    updatedAt: Type.String({ description: 'When its last entry was recorded.' }),
    prompts: Type.Integer(),
    entries: Type.Integer({ description: 'Prompts and answers together.' }),
    first: Type.String({ description: 'The start of its first prompt, up to 200 characters.' }),
  },
  { examples: [sessionExample] },
)

const SessionQuery = Type.Object(
  {
    query: Type.Optional(
      Type.String({ minLength: 1, maxLength: 200, description: 'Only sessions with these words, in any case.' }),
    ),
    project: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    limit: Type.Integer({ minimum: 1, maximum: MAX_PAGE, default: 100, description: 'How many, at most.' }),
  },
  { additionalProperties: false },
)

type Session = Static<typeof Session>

const NotFound = Type.Object(
  { statusCode: Type.Integer(), code: Type.String(), error: Type.String(), message: Type.String() },
  {
    examples: [{ statusCode: 404, code: 'JOURNAL_NOT_FOUND', error: 'Not Found', message: 'no journal entry 99' }],
  },
)

export interface JournalApi {
  addPrompt(prompt: Static<typeof NewPrompt>): Promise<Entry>
  addResponse(response: Static<typeof NewResponse>): Promise<Entry>
  list(query?: Partial<Static<typeof Query>>): Promise<{ entries: Entry[]; next: number | null }>
  // The conversations with ACP agents the journal recorded, the latest first.
  sessions(query?: Partial<Static<typeof SessionQuery>>): Promise<Session[]>
  get(id: number): Promise<(Entry & { responses?: Entry[] }) | null>
}

declare module 'argus' {
  interface ArgusModules {
    journal: JournalApi
  }
}

// A row as Postgres returns it: bigint as a string, timestamps as Dates.
interface Row {
  id: string
  kind: 'prompt' | 'response'
  at: Date
  created_at: Date
  size_bytes: number
  size_chars: number
  content: string
  agent: string | null
  project: string | null
  terminal: string | null
  reply_to: string | null
  meta: Record<string, unknown>
}

const toEntry = (row: Row): Entry => ({
  id: Number(row.id),
  kind: row.kind,
  at: row.at.toISOString(),
  createdAt: row.created_at.toISOString(),
  sizeBytes: row.size_bytes,
  sizeChars: row.size_chars,
  content: row.content,
  agent: row.agent,
  project: row.project,
  terminal: row.terminal,
  replyTo: row.reply_to === null ? null : Number(row.reply_to),
  meta: row.meta,
})

class JournalError extends Error {
  readonly statusCode: number
  readonly code: string
  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const stringsOf = (record: Record<string, unknown>): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

// An error in Fastify's shape.
const refusal = (err: JournalError) => ({
  statusCode: err.statusCode,
  code: err.code,
  error: err.statusCode === 404 ? 'Not Found' : 'Bad Request',
  message: err.message,
})

const COLUMNS = 'id, kind, at, created_at, size_bytes, size_chars, content, agent, project, terminal, reply_to, meta'

const journal: ArgusModule<JournalApi> = async (app) => {
  // Made once, by whichever server starts first: the lock is named after the module, and ends with the transaction.
  await app.pg.transact(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('journal'))")
    await client.query('create schema if not exists journal')
    await client.query(`create table if not exists journal.entries (
      id bigserial primary key,
      kind text not null check (kind in ('prompt', 'response')),
      at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      size_bytes integer not null,
      size_chars integer not null,
      content text not null,
      agent text,
      project text,
      terminal text,
      reply_to bigint references journal.entries (id) on delete set null,
      meta jsonb not null default '{}'
    )`)
    await client.query('create index if not exists entries_at on journal.entries (at desc, id desc)')
    await client.query('create index if not exists entries_reply_to on journal.entries (reply_to)')
    await client.query('create index if not exists entries_agent on journal.entries (agent, at desc)')
    await client.query('create index if not exists entries_project on journal.entries (project, at desc)')
    await client.query("create index if not exists entries_session on journal.entries ((meta->>'session'), id)")
  })

  const insert = async (kind: Row['kind'], input: Static<typeof NewResponse>): Promise<Entry> => {
    if (input.replyTo !== undefined) {
      const { rows } = await app.pg.query<{ kind: string }>('select kind from journal.entries where id = $1', [
        input.replyTo,
      ])
      const [prompt] = rows
      if (prompt === undefined)
        throw new JournalError(404, 'JOURNAL_NOT_FOUND', `no journal entry ${String(input.replyTo)}`)
      if (prompt.kind !== 'prompt') {
        throw new JournalError(
          400,
          'JOURNAL_NOT_A_PROMPT',
          `entry ${String(input.replyTo)} is a response, not a prompt`,
        )
      }
    }
    const { rows } = await app.pg.query<Row>(
      `insert into journal.entries (kind, at, size_bytes, size_chars, content, agent, project, terminal, reply_to, meta)
       values ($1, coalesce($2::timestamptz, now()), octet_length($3::text), char_length($3::text), $3, $4, $5, $6, $7, $8)
       returning ${COLUMNS}`,
      [
        kind,
        input.at ?? null,
        input.content,
        input.agent ?? null,
        input.project ?? null,
        input.terminal ?? null,
        input.replyTo ?? null,
        JSON.stringify(input.meta ?? {}),
      ],
    )
    const [row] = rows
    if (row === undefined) throw new Error('the insert returned no row')
    return toEntry(row)
  }

  // Every prompt sent through the terminals module (a route or its API) is recorded before the sender gets the answer,
  // with the terminal's address and its labels agent and project. A failure here is logged by terminals and changes
  // nothing for the send.
  const { terminals } = app.modules
  const stop = terminals.onCall(async ({ method, params, result }) => {
    if (method !== 'terminal.send' || typeof params.text !== 'string' || params.text === '') return
    const named = typeof params.terminal === 'string' ? params.terminal : undefined
    const facts = named === undefined ? undefined : await terminalFacts(named)
    const turn = isObject(result) && typeof result.turn === 'number' ? result.turn : undefined
    await insert('prompt', {
      content: params.text,
      terminal: facts?.address ?? named,
      agent: facts?.labels.agent,
      project: facts?.labels.project,
      meta: { via: 'terminal.send', ...(turn !== undefined && { turn }) },
    })
  })
  app.addHook('onClose', async () => {
    stop()
  })

  // The terminal's address and labels, from herdr-core; nothing when it cannot say.
  const terminalFacts = async (terminal: string) => {
    try {
      const answer = await terminals.call('terminal.get', { terminal })
      if (!isObject(answer)) return undefined
      const labels: Record<string, string | undefined> = isObject(answer.labels) ? stringsOf(answer.labels) : {}
      return { address: typeof answer.address === 'string' ? answer.address : terminal, labels }
    } catch {
      return undefined
    }
  }

  // The conversations of the ACP agents (the terminals module's agent.*): each turn that ended is recorded, its prompt
  // (and the prompts sent into it while it ran) and the agent's own answers, each answer replying to the prompt before
  // it. meta holds the session (the agent's id) and the entry's index in its conversation, which is what keeps an
  // entry from being recorded twice; tool calls and subagents' words are not journal entries. Conversations that were
  // there before the journal saw them (an agent found again after a restart) are recorded when it first looks.
  const recordAgent = async (id: string) => {
    let got: Awaited<ReturnType<typeof terminals.agents.get>>
    try {
      got = await terminals.agents.get(id)
    } catch {
      return // Gone meanwhile.
    }
    const { agent, entries } = got
    const ended = entries.findLastIndex((entry) => entry.kind === 'turn')
    if (ended === -1) return
    const { rows } = await app.pg.query<{ id: string; index: string }>(
      "select id, meta->>'index' as index from journal.entries where meta->>'session' = $1 and meta->>'via' = 'agent'",
      [id],
    )
    const recorded = new Map(rows.map((row) => [Number(row.index), Number(row.id)]))
    const labels = {
      agent: agent.name,
      project: agent.cwd.split('/').findLast((part) => part !== ''),
      terminal: agent.terminal,
    }
    const meta = (index: number) => ({
      via: 'agent',
      session: id,
      index,
      kind: agent.kind,
      cwd: agent.cwd,
      ...(agent.on !== undefined && { on: agent.on }),
    })
    let prompt: number | undefined
    for (const [index, entry] of entries.slice(0, ended).entries()) {
      const had = recorded.get(index)
      if (entry.kind === 'user') {
        const attached = (entry.images?.length ?? 0) + (entry.files?.length ?? 0)
        const content = entry.text === '' ? `[${String(attached)} attached]` : entry.text
        prompt = had ?? (await insert('prompt', { content, ...labels, meta: meta(index) })).id
      } else if (entry.kind === 'agent' && entry.parent === undefined && entry.text !== '' && had === undefined) {
        await insert('response', { content: entry.text, replyTo: prompt, ...labels, meta: meta(index) })
      }
    }
  }
  // One agent's recordings run one after another, so that two of them never record the same entry.
  const recording = new Map<string, Promise<void>>()
  const record = (id: string) => {
    const next = (recording.get(id) ?? Promise.resolve())
      .then(() => recordAgent(id))
      .catch((err: unknown) => {
        app.log.warn({ err, agent: id }, "an agent's conversation could not be recorded")
      })
    recording.set(id, next)
  }
  const seen = new Set<string>()
  const stopAgents = terminals.agents.subscribe((event) => {
    if (event.type === 'entry' && event.entry.kind === 'turn') record(event.agent)
    else if (event.type === 'agent' && !seen.has(event.agent.id)) {
      seen.add(event.agent.id)
      record(event.agent.id)
    }
  })
  // The agents that are there already, once herdr-core has given them back.
  void terminals.agents.found().then(() => {
    for (const agent of terminals.agents.list()) {
      seen.add(agent.id)
      record(agent.id)
    }
  })
  app.addHook('onClose', async () => {
    stopAgents()
    await Promise.all(recording.values())
  })

  const sessions = async (query: Partial<Static<typeof SessionQuery>> = {}): Promise<Session[]> => {
    const where = ["meta->>'via' = 'agent'"]
    const values: unknown[] = []
    if (query.project !== undefined) {
      values.push(query.project)
      where.push(`project = $${String(values.length)}`)
    }
    let having = ''
    if (query.query !== undefined) {
      // The words as they are, not as a pattern.
      values.push(`%${query.query.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`)
      having = `having bool_or(content ilike $${String(values.length)} or agent ilike $${String(values.length)})`
    }
    values.push(Math.min(query.limit ?? 100, MAX_PAGE))
    const { rows } = await app.pg.query<{
      session: string
      agent: string | null
      project: string | null
      kind: string | null
      cwd: string | null
      started: Date
      updated: Date
      prompts: string
      entries: string
      first: string | null
    }>(
      `select meta->>'session' as session,
              (array_agg(agent order by id desc))[1] as agent,
              (array_agg(project order by id desc))[1] as project,
              (array_agg(meta->>'kind' order by id desc))[1] as kind,
              (array_agg(meta->>'cwd' order by id desc))[1] as cwd,
              min(at) as started, max(at) as updated,
              count(*) filter (where kind = 'prompt') as prompts, count(*) as entries,
              left((array_agg(content order by id) filter (where kind = 'prompt'))[1], 200) as first
       from journal.entries where ${where.join(' and ')}
       group by meta->>'session' ${having}
       order by max(id) desc limit $${String(values.length)}`,
      values,
    )
    return rows.map((row) => ({
      session: row.session,
      agent: row.agent,
      project: row.project,
      kind: row.kind,
      cwd: row.cwd,
      startedAt: row.started.toISOString(),
      updatedAt: row.updated.toISOString(),
      prompts: Number(row.prompts),
      entries: Number(row.entries),
      first: row.first ?? '',
    }))
  }

  const list = async (query: Partial<Static<typeof Query>> = {}) => {
    const where: string[] = []
    const values: unknown[] = []
    const add = (sql: string, value: unknown) => {
      values.push(value)
      where.push(sql.replace('?', `$${String(values.length)}`))
    }
    if (query.kind !== undefined) add('kind = ?', query.kind)
    if (query.agent !== undefined) add('agent = ?', query.agent)
    if (query.project !== undefined) add('project = ?', query.project)
    if (query.terminal !== undefined) add('terminal = ?', query.terminal)
    if (query.replyTo !== undefined) add('reply_to = ?', query.replyTo)
    if (query.session !== undefined) add("meta->>'session' = ?", query.session)
    if (query.since !== undefined) add('at >= ?', query.since)
    if (query.until !== undefined) add('at < ?', query.until)
    if (query.before !== undefined) add('id < ?', query.before)
    const limit = Math.min(query.limit ?? 50, MAX_PAGE)
    values.push(limit + 1)
    const { rows } = await app.pg.query<Row>(
      `select ${COLUMNS} from journal.entries ${where.length === 0 ? '' : `where ${where.join(' and ')}`}
       order by id desc limit $${String(values.length)}`,
      values,
    )
    const entries = rows.slice(0, limit).map(toEntry)
    const last = entries.at(-1)
    return { entries, next: rows.length > limit && last !== undefined ? last.id : null }
  }

  const get = async (id: number) => {
    const { rows } = await app.pg.query<Row>(`select ${COLUMNS} from journal.entries where id = $1`, [id])
    const [row] = rows
    if (row === undefined) return null
    const entry = toEntry(row)
    if (entry.kind !== 'prompt') return entry
    const answers = await app.pg.query<Row>(`select ${COLUMNS} from journal.entries where reply_to = $1 order by id`, [
      id,
    ])
    return { ...entry, responses: answers.rows.map(toEntry) }
  }

  // POST /api/journal/prompts
  app.post(
    '/prompts',
    {
      schema: {
        description:
          'Records a prompt as it is sent to an agent: its text, with its size, time, agent, project, terminal and any meta. Answers the entry, with its id for the answers.',
        body: NewPrompt,
        response: { 201: Entry },
      },
    },
    async (request, reply) => {
      reply.code(201)
      return insert('prompt', request.body)
    },
  )

  // POST /api/journal/responses
  app.post(
    '/responses',
    {
      schema: {
        description:
          "Records an agent's answer: its text, with its size, time, agent, project, terminal and any meta, and with replyTo the prompt it answers.",
        body: NewResponse,
        response: { 201: Entry, 400: NotFound, 404: NotFound },
      },
    },
    async (request, reply) => {
      try {
        const entry = await insert('response', request.body)
        return await reply.code(201).send(entry)
      } catch (err) {
        if (!(err instanceof JournalError)) throw err
        return reply.code(err.statusCode === 404 ? 404 : 400).send(refusal(err))
      }
    },
  )

  // GET /api/journal/entries
  app.get(
    '/entries',
    {
      schema: {
        description:
          'The entries, newest first, filtered by kind, agent, project, terminal, session, the prompt they answer, and time; a page at a time (limit, then before=next).',
        querystring: Query,
        response: { 200: Page },
      },
    },
    (request) => list(request.query),
  )

  // GET /api/journal/sessions
  app.get(
    '/sessions',
    {
      schema: {
        description:
          "The conversations with ACP agents (the terminals module's agent.*) the journal recorded, the latest first: each with its agent, project, when it began and was last added to, how many prompts and entries, and the start of its first prompt. Its entries: /entries?session=<session>. A conversation stays here after its agent is forgotten (agent.rm).",
        querystring: SessionQuery,
        response: {
          200: Type.Object({ sessions: Type.Array(Session) }, { examples: [{ sessions: [sessionExample] }] }),
        },
      },
    },
    (request) => sessions(request.query).then((found) => ({ sessions: found })),
  )

  // GET /api/journal/entries/:id
  app.get(
    '/entries/:id',
    {
      schema: {
        description: 'One entry; a prompt comes with its answers, oldest first.',
        params: Id,
        response: { 200: EntryWithResponses, 404: NotFound },
      },
    },
    async (request, reply) => {
      const entry = await get(request.params.id)
      if (entry === null) {
        return reply
          .code(404)
          .send(refusal(new JournalError(404, 'JOURNAL_NOT_FOUND', `no journal entry ${String(request.params.id)}`)))
      }
      return entry
    },
  )

  return {
    addPrompt: (prompt) => insert('prompt', prompt),
    addResponse: (response) => insert('response', response),
    list,
    sessions,
    get,
  }
}

export default journal
