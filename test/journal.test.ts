// The journal module against the Docker Postgres. The database is the one the operator's own server may use, so the
// tests never drop the journal: each works within a project of its own.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test, afterEach } from 'node:test'

import type { FastifyInstance } from 'fastify'

import type { Config } from '../src/config.ts'
import { buildServer } from '../src/server.ts'
import { fakeHc } from './fake-hc.ts'
import type { FakeHc } from './fake-hc.ts'
import { TOKEN, auth, get, needStores, status, testConfig, withStores } from './helpers.ts'

let apps: FastifyInstance[] = []
let fakes: FakeHc[] = []

afterEach(async () => {
  for (const app of apps) await app.close()
  apps = []
  for (const fake of fakes) await fake.close()
  fakes = []
})

const TMP = path.join(import.meta.dirname, '.tmp')

// The repository's modules with Postgres; terminals reaches the given socket, else none (it runs without herdr-core).
async function start(socket?: string): Promise<FastifyInstance> {
  const modules: Config['modules'] =
    socket === undefined ? {} : { terminals: { enabled: true, settings: { socket, reconnectMs: 100 } } }
  const app = await buildServer({
    config: testConfig({ modulesDir: path.resolve('modules'), postgres: withStores.postgres, modules }),
    token: TOKEN,
  })
  apps.push(app)
  return app
}

const contents = (page: { entries: { content: string }[] }) => page.entries.map((e) => e.content)

const project = () => `test-${crypto.randomUUID()}`

function post(app: FastifyInstance, url: string, payload: object) {
  return app.inject({ method: 'POST', url: `/api/journal${url}`, headers: auth, payload })
}

test('journal records a prompt with its size, time and labels', needStores, async () => {
  const app = await start()
  assert.deepEqual((await status(app)).journal, ['running', undefined])
  const p = project()
  const r = await post(app, '/prompts', {
    content: 'привет 👋',
    agent: 'reviewer',
    project: p,
    terminal: 't7',
    meta: { model: 'm1' },
  })
  assert.equal(r.statusCode, 201)
  const entry = r.json()
  assert.equal(entry.kind, 'prompt')
  assert.equal(entry.content, 'привет 👋')
  assert.equal(entry.sizeBytes, Buffer.byteLength('привет 👋'))
  assert.equal(entry.sizeChars, 8)
  assert.equal(entry.agent, 'reviewer')
  assert.equal(entry.project, p)
  assert.equal(entry.terminal, 't7')
  assert.equal(entry.replyTo, null)
  assert.deepEqual(entry.meta, { model: 'm1' })
  assert.ok(Math.abs(Date.parse(entry.at) - Date.now()) < 60_000)

  const at = '2026-01-02T03:04:05.000Z'
  const timed = (await post(app, '/prompts', { content: 'x', project: p, at })).json()
  assert.equal(timed.at, at)
  assert.equal(timed.agent, null)
  assert.deepEqual(timed.meta, {})
})

test('journal links responses to their prompt', needStores, async () => {
  const app = await start()
  const p = project()
  const prompt = (await post(app, '/prompts', { content: 'question', project: p })).json()
  const a = await post(app, '/responses', { content: 'answer one', replyTo: prompt.id, project: p })
  assert.equal(a.statusCode, 201)
  assert.equal(a.json().kind, 'response')
  assert.equal(a.json().replyTo, prompt.id)
  await post(app, '/responses', { content: 'answer two', replyTo: prompt.id, project: p })

  const one = (await get(app, `/api/journal/entries/${String(prompt.id)}`)).json()
  assert.equal(one.content, 'question')
  assert.deepEqual(
    one.responses.map((e: { content: string }) => e.content),
    ['answer one', 'answer two'],
  )

  const response = (await get(app, `/api/journal/entries/${String(a.json().id)}`)).json()
  assert.equal(response.responses, undefined)

  const loose = await post(app, '/responses', { content: 'no prompt', project: p })
  assert.equal(loose.statusCode, 201)
  assert.equal(loose.json().replyTo, null)
})

test('journal refuses a response to a missing entry or to a response', needStores, async () => {
  const app = await start()
  const p = project()
  const missing = await post(app, '/responses', { content: 'x', replyTo: 2 ** 40, project: p })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().code, 'JOURNAL_NOT_FOUND')

  const prompt = (await post(app, '/prompts', { content: 'q', project: p })).json()
  const answer = (await post(app, '/responses', { content: 'a', replyTo: prompt.id, project: p })).json()
  const wrong = await post(app, '/responses', { content: 'b', replyTo: answer.id, project: p })
  assert.equal(wrong.statusCode, 400)
  assert.deepEqual(wrong.json(), {
    statusCode: 400,
    code: 'JOURNAL_NOT_A_PROMPT',
    error: 'Bad Request',
    message: `entry ${String(answer.id)} is a response, not a prompt`,
  })

  const none = await get(app, `/api/journal/entries/${String(2 ** 40)}`)
  assert.equal(none.statusCode, 404)
  assert.equal(none.json().code, 'JOURNAL_NOT_FOUND')
})

test('journal refuses a bad body', needStores, async () => {
  const app = await start()
  assert.equal((await post(app, '/prompts', {})).statusCode, 400)
  assert.equal((await post(app, '/prompts', { content: '' })).statusCode, 400)
  assert.equal((await post(app, '/prompts', { content: 'x', at: 'yesterday' })).statusCode, 400)
  // Fastify drops a field the schema does not name (removeAdditional): a prompt keeps no replyTo.
  const p = project()
  const kept = await post(app, '/prompts', { content: 'x', project: p, replyTo: 1, extra: true })
  assert.equal(kept.statusCode, 201)
  assert.equal(kept.json().replyTo, null)
})

test('journal lists entries newest first, filtered and a page at a time', needStores, async () => {
  const app = await start()
  const p = project()
  const prompts = []
  for (const [i, agent] of ['a', 'b', 'a'].entries()) {
    prompts.push(
      (
        await post(app, '/prompts', {
          content: `p${String(i)}`,
          agent,
          project: p,
          at: `2026-05-0${String(i + 1)}T00:00:00Z`,
        })
      ).json(),
    )
  }
  const [first] = prompts
  assert.ok(first !== undefined)
  await post(app, '/responses', { content: 'r0', replyTo: first.id, agent: 'a', project: p })

  const list = async (query: string) => (await get(app, `/api/journal/entries?project=${p}${query}`)).json()

  assert.deepEqual(contents(await list('')), ['r0', 'p2', 'p1', 'p0'])
  assert.deepEqual(contents(await list('&kind=prompt')), ['p2', 'p1', 'p0'])
  assert.deepEqual(contents(await list('&agent=b')), ['p1'])
  assert.deepEqual(contents(await list(`&replyTo=${String(first.id)}`)), ['r0'])
  assert.deepEqual(contents(await list('&kind=prompt&since=2026-05-02T00:00:00Z&until=2026-05-03T00:00:00Z')), ['p1'])

  const page1 = await list('&limit=3')
  assert.deepEqual(contents(page1), ['r0', 'p2', 'p1'])
  assert.equal(typeof page1.next, 'number')
  const page2 = await list(`&limit=3&before=${String(page1.next)}`)
  assert.deepEqual(contents(page2), ['p0'])
  assert.equal(page2.next, null)

  assert.equal((await get(app, '/api/journal/entries?limit=501')).statusCode, 400)
  assert.equal((await get(app, '/api/journal/entries?kind=other')).statusCode, 400)
})

test(
  'journal records every terminal.send through terminals, with the terminal and its labels',
  needStores,
  async () => {
    fs.mkdirSync(TMP, { recursive: true })
    const fake = await fakeHc(path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock'))
    fakes.push(fake)
    const p = project()
    const [shell] = fake.terminals
    assert.ok(shell !== undefined)
    shell.labels = { agent: 'reviewer', project: p, role: 'test' }
    const app = await start(fake.socket)
    assert.deepEqual((await status(app)).journal, ['running', undefined])

    const send = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/terminals/terminal.send', headers: auth, payload })
    const sent = await send({ terminal: 'shell', text: 'Review src/auth.ts' })
    assert.equal(sent.statusCode, 200, sent.body)
    assert.equal((await send({ terminal: 'nope', text: 'lost' })).statusCode, 404)

    const { entries } = (await get(app, `/api/journal/entries?project=${p}`)).json()
    assert.equal(entries.length, 1, 'a refused send is not recorded')
    assert.deepEqual(
      {
        kind: entries[0].kind,
        content: entries[0].content,
        terminal: entries[0].terminal,
        agent: entries[0].agent,
        meta: entries[0].meta,
      },
      {
        kind: 'prompt',
        content: 'Review src/auth.ts',
        terminal: 't1',
        agent: 'reviewer',
        meta: { via: 'terminal.send', turn: sent.json().turn },
      },
    )
  },
)

// Messages as a .jsonl file holds them: one per line.
const lines = (messages: object[]) => messages.map((m) => `${JSON.stringify(m)}\n`).join('')

// A finished ACP agent, as herdr-core keeps it: a terminal with the agents' labels, and its two files.
function finishedAgent(fake: FakeHc, id: string, turns: { prompt: string; answers: string[]; open?: boolean }[]): void {
  const dir = fs.mkdtempSync(path.join(TMP, 'journal-agent-'))
  const sent: object[] = [
    { jsonrpc: '2.0', id: 'r.1', method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 'r.2', method: 'session/new', params: { cwd: '/home/me/billing-api' } },
  ]
  const got: object[] = [
    { jsonrpc: '2.0', id: 'r.1', result: { protocolVersion: 1, agentCapabilities: {} } },
    { jsonrpc: '2.0', id: 'r.2', result: { sessionId: 's1' } },
  ]
  for (const [n, turn] of turns.entries()) {
    const request = `r.${String(n + 3)}`
    sent.push({
      jsonrpc: '2.0',
      id: request,
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [{ type: 'text', text: turn.prompt }] },
    })
    for (const [k, answer] of turn.answers.entries()) {
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } }
      got.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } })
      // A tool call between two answers, so they are two entries; it is not a journal entry itself.
      if (k < turn.answers.length - 1) {
        const call = {
          sessionUpdate: 'tool_call',
          toolCallId: `t${String(n)}${String(k)}`,
          title: 'ls',
          status: 'completed',
        }
        got.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: call } })
      }
    }
    if (turn.open !== true) got.push({ jsonrpc: '2.0', id: request, result: { stopReason: 'end_turn' } })
  }
  fs.writeFileSync(path.join(dir, 'in.jsonl'), lines(sent))
  fs.writeFileSync(path.join(dir, 'out.jsonl'), lines(got))
  fake.terminals.push({
    address: `t${String(fake.terminals.length + 1)}`,
    name: 'billing refactor',
    argv: ['sh'],
    labels: { 'argus.agent': id, 'argus.kind': 'claude', 'argus.dir': dir },
    state: 'finished',
    cwd: '/home/me/billing-api',
  })
}

test(
  "journal records the ended turns of an ACP agent's conversation, once, and lists it as a session",
  needStores,
  async () => {
    fs.mkdirSync(TMP, { recursive: true })
    const fake = await fakeHc(path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock'))
    fakes.push(fake)
    const id = `a${crypto.randomUUID().slice(0, 8)}`
    finishedAgent(fake, id, [
      { prompt: 'Pull the invoice logic out.', answers: ['Looking.', 'Done: InvoiceService.'] },
      { prompt: 'And the tests?', answers: ['Added three.'] },
      { prompt: 'One more thing', answers: ['On it'], open: true },
    ])
    const app = await start(fake.socket)
    const entriesOf = async () =>
      (await get(app, `/api/journal/entries?session=${id}&limit=50`)).json().entries.toReversed() as {
        id: number
        kind: string
        content: string
        agent: string
        project: string
        replyTo: number | null
        meta: Record<string, unknown>
      }[]
    let entries = await entriesOf()
    for (let tries = 0; tries < 100 && entries.length < 5; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      entries = await entriesOf()
    }
    // The turn that has not ended is not recorded yet; a tool call never is.
    assert.deepEqual(
      entries.map((e) => [e.kind, e.content]),
      [
        ['prompt', 'Pull the invoice logic out.'],
        ['response', 'Looking.'],
        ['response', 'Done: InvoiceService.'],
        ['prompt', 'And the tests?'],
        ['response', 'Added three.'],
      ],
    )
    const [first, , second] = entries
    assert.ok(first !== undefined && second !== undefined)
    assert.equal(first.agent, 'billing refactor')
    assert.equal(first.project, 'billing-api')
    assert.deepEqual(first.meta, { via: 'agent', session: id, index: 0, kind: 'claude', cwd: '/home/me/billing-api' })
    assert.equal(second.replyTo, first.id)

    const listed = (await get(app, `/api/journal/sessions?query=${encodeURIComponent('invoiceservice')}`)).json()
    const session = listed.sessions.find((s: { session: string }) => s.session === id)
    assert.equal(session.agent, 'billing refactor')
    assert.equal(session.kind, 'claude')
    assert.equal(session.prompts, 2)
    assert.equal(session.entries, 5)
    assert.equal(session.first, 'Pull the invoice logic out.')
    const none = (await get(app, '/api/journal/sessions?query=no-such-words-anywhere-100%25')).json()
    assert.deepEqual(none.sessions, [])

    // A server started again over the same agent records nothing twice.
    await app.close()
    apps = []
    const again = await start(fake.socket)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const after = (await get(again, `/api/journal/entries?session=${id}&limit=50`)).json().entries
    assert.equal(after.length, 5)
    await again.pg.query("delete from journal.entries where meta->>'session' = $1", [id])
  },
)
