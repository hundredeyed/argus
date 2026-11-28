import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

// Each shape is one TypeBox definition. Fastify validates a request body with it and serializes an answer with it
// (only the listed properties are sent), and the types come from the same definition: the app a module receives
// already types request.body and each handler's answer by the route's schema.
// `examples` are shown with each endpoint by GET /core/skill/notes and `argus skill notes`.
const Note = Type.Object({ id: Type.Integer(), text: Type.String() }, { examples: [{ id: 1, text: 'buy milk' }] })
const AddNoteBody = Type.Object(
  { text: Type.String({ minLength: 1, maxLength: 10_000 }) },
  { additionalProperties: false, examples: [{ text: 'buy milk' }] },
)
const NoteList = Type.Object(
  { notes: Type.Array(Note), count: Type.Optional(Type.Integer()) },
  { examples: [{ notes: [{ id: 1, text: 'buy milk' }], count: 1 }] },
)
const Greeting = Type.Object({ message: Type.String() }, { examples: [{ message: 'hello, notes' }] })

export type Note = Static<typeof Note>

export interface NotesApi {
  add(text: string): Promise<Note>
  list(): Promise<Note[]>
}

declare module 'argus' {
  interface ArgusModules {
    notes: NotesApi
  }
}

const COUNT_KEY = 'notes:count'

// A row as Postgres returns it: a bigserial comes as a string.
interface NoteRow {
  id: string
  text: string
}

const toNote = (row: NoteRow): Note => ({ id: Number(row.id), text: row.text })

const notes: ArgusModule<NotesApi> = async (app) => {
  const { hello } = app.modules
  const counting = app.hasDecorator('redis') // Redis is nice to have, so it is not declared in needs

  // "if not exists" is not safe when two servers start at once on a fresh database: both may try to create, and one
  // fails. So the statements run in one transaction (transact gives it one client) that first takes a lock named
  // after the module; the second server waits for it, then finds everything made. The lock ends with the transaction.
  await app.pg.transact(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('notes'))")
    await client.query('create schema if not exists notes')
    await client.query('create table if not exists notes.notes (id bigserial primary key, text text not null)')
  })

  const api: NotesApi = {
    async add(text) {
      const { rows } = await app.pg.query<NoteRow>('insert into notes.notes (text) values ($1) returning id, text', [
        text,
      ])
      const [row] = rows
      if (row === undefined) throw new Error('the insert returned no row')
      // The note is saved; the count is nice to have, so a Redis failure does not fail the call.
      if (counting) {
        try {
          await app.redis.incr(COUNT_KEY)
        } catch (err) {
          app.log.warn({ err, noteId: row.id }, 'note saved but not counted')
        }
      }
      return toNote(row)
    },
    async list() {
      const { rows } = await app.pg.query<NoteRow>('select id, text from notes.notes order by id')
      return rows.map(toNote)
    },
  }

  // POST /api/notes/
  app.post(
    '/',
    {
      schema: {
        description:
          'Adds a note to the table notes.notes and answers it with its new id. When Redis is there, it also adds one to the count of notes ever added.',
        // An AI agent with write on notes may add one (it only adds: the module edits and deletes nothing).
        agent: 'write',
        body: AddNoteBody,
        response: { 201: Note },
      },
    },
    async (request, reply) => {
      reply.code(201)
      return api.add(request.body.text)
    },
  )

  // GET /api/notes/: the notes oldest first, and how many were ever added when Redis is present.
  app.get(
    '/',
    {
      schema: {
        description:
          'Every note, oldest first, and when Redis is there the count of notes ever added. Changes nothing.',
        agent: 'read',
        response: { 200: NoteList },
      },
    },
    async () => {
      const list = await api.list()
      if (!counting) return { notes: list }
      // The key is another program's to overwrite: a value that is not a count is left out, not sent or failed on.
      const count = Number((await app.redis.get(COUNT_KEY)) ?? 0)
      return Number.isSafeInteger(count) ? { notes: list, count } : { notes: list }
    },
  )

  // GET /api/notes/greet: a call to another module.
  app.get(
    '/greet',
    {
      schema: {
        description:
          "A greeting for notes from the hello module's greet(): the example of a call to another module. Changes nothing.",
        response: { 200: Greeting },
      },
    },
    async () => ({ message: hello.greet('notes') }),
  )

  return api
}

export default notes
