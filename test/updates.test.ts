// The routes that update and restart the server, with what the process does to itself made up here: argus update's
// answers are canned, and a restart is only counted. The real ones are tested in test/install.test.ts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import type { UpdateReportAnswer, UpdatesAnswer } from '../src/schemas.ts'
import { buildServer } from '../src/server.ts'
import type { Self } from '../src/updates.ts'
import { TOKEN, UNAUTHORIZED, auth, refusal, testConfig, within } from './helpers.ts'

const report = (more: Partial<UpdateReportAnswer> = {}): UpdateReportAnswer => ({
  dryRun: true,
  changed: true,
  core: { now: '0.2.3', commit: 'aaaaaaa', latest: '0.2.4', latestCommit: 'bbbbbbb', result: 'update', notes: [] },
  modules: [
    { name: 'terminals', now: '0.2.15', latest: '0.2.18', to: '0.2.18', result: 'update', notes: [] },
    { name: 'files', now: '0.1.0', latest: '0.1.0', to: null, result: 'current', notes: [] },
  ],
  ...more,
})

// What the made-up process was asked, and its answers: each run of argus update waits until the test lets it end.
interface Fake {
  self: Self
  runs: string[][]
  restarts: number
  // Ends the oldest run still waiting, with what argus update prints.
  finish(stdout: string, stderr?: string): void
}

function fake(): Fake {
  const waiting: ((answer: { stdout: string; stderr: string }) => void)[] = []
  const made: Fake = {
    runs: [],
    restarts: 0,
    self: {
      update: (args) => {
        made.runs.push(args)
        return new Promise((resolve) => {
          waiting.push(resolve)
        })
      },
      restart: () => {
        made.restarts += 1
      },
    },
    finish: (stdout, stderr = '') => {
      const next = waiting.shift()
      assert.ok(next, 'a run of argus update is waiting')
      next({ stdout, stderr })
    },
  }
  return made
}

const state = async (app: FastifyInstance, query = ''): Promise<UpdatesAnswer> => {
  const reply = await app.inject({ url: `/core/updates${query}`, headers: auth })
  assert.equal(reply.statusCode, 200, reply.body)
  return reply.json<UpdatesAnswer>()
}

// Asks until the answer is as wanted: what a run of argus update ends is seen a turn of the loop later.
const until = (app: FastifyInstance, wanted: (answer: UpdatesAnswer) => boolean, what: string) =>
  within(
    (async () => {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- a poll: each ask after the one before
        const answer = await state(app)
        if (wanted(answer)) return answer
        // oxlint-disable-next-line no-await-in-loop -- a poll
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })(),
    2000,
    what,
  )

test('a server that is only built cannot update or restart itself', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    const no = refusal(
      501,
      'ARGUS_UNSUPPORTED',
      'this server cannot update or restart itself: it was not started with argus or node src/main.ts',
    )
    assert.deepEqual((await app.inject({ url: '/core/updates', headers: auth })).json(), no)
    assert.deepEqual((await app.inject({ method: 'POST', url: '/core/update', headers: auth })).json(), no)
    assert.deepEqual((await app.inject({ method: 'POST', url: '/core/restart', headers: auth })).json(), no)
    // Like every route, they need the token; and no AI agent may call them.
    assert.deepEqual((await app.inject({ method: 'POST', url: '/core/update' })).json(), UNAUTHORIZED)
    const skill = (await app.inject({ url: '/core/skill', headers: auth })).json<{
      endpoints: { method: string; url: string; agent?: string }[]
    }>()
    const ours = skill.endpoints.filter((e) => ['/core/updates', '/core/update', '/core/restart'].includes(e.url))
    assert.deepEqual(
      ours.map((e) => [e.method, e.url, e.agent]),
      [
        ['GET', '/core/updates', undefined],
        ['POST', '/core/update', undefined],
        ['POST', '/core/restart', undefined],
      ],
    )
  } finally {
    await app.close()
  }
})

test('the check for updates runs when asked, not more than once at a time, and keeps what it found when one fails', async () => {
  const made = fake()
  const app = await buildServer({ config: testConfig(), token: TOKEN, self: made.self })
  try {
    // The first ask starts a check and answers at once, knowing nothing yet.
    const first = await state(app)
    assert.deepEqual(first, {
      checkedAt: null,
      checking: true,
      updating: false,
      available: false,
      core: null,
      modules: [],
      error: null,
      last: null,
    })
    await state(app)
    assert.deepEqual(made.runs, [['--dry-run']])

    made.finish(JSON.stringify(report()))
    const found = await until(app, (answer) => !answer.checking, 'the check ended')
    assert.equal(found.available, true)
    assert.equal(found.core?.latest, '0.2.4')
    assert.deepEqual(
      found.modules.map((m) => [m.name, m.to]),
      [
        ['terminals', '0.2.18'],
        ['files', null],
      ],
    )
    assert.ok(found.checkedAt !== null && Date.now() - Date.parse(found.checkedAt) < 2000)

    // Fresh enough: asking again checks nothing, unless the ask says to.
    await state(app)
    assert.equal(made.runs.length, 1)
    assert.equal((await state(app, '?refresh=true')).checking, true)
    assert.equal(made.runs.length, 2)
    assert.equal((await app.inject({ url: '/core/updates?refresh=perhaps', headers: auth })).statusCode, 400)

    // A check that fails says why, and what was found before stays.
    made.finish('', 'argus: git fetch failed: Could not resolve hostname github.com\n')
    const failed = await until(app, (answer) => !answer.checking, 'the second check ended')
    assert.equal(failed.error, 'git fetch failed: Could not resolve hostname github.com')
    assert.equal(failed.available, true)
    assert.equal(failed.modules.length, 2)

    // Something that is not argus update's answer is a failure too.
    await state(app, '?refresh=true')
    made.finish(JSON.stringify({ changed: 'yes' }))
    const odd = await until(app, (answer) => !answer.checking, 'the third check ended')
    assert.match(odd.error ?? '', /^argus update answered something else: /)
  } finally {
    await app.close()
  }
})

test('an update runs once at a time, restarts the server when something moved, and its result outlives the restart', async () => {
  const made = fake()
  const config = testConfig()
  const app = await buildServer({ config, token: TOKEN, self: made.self })
  const post = (url: string) => app.inject({ method: 'POST', url, headers: auth })
  try {
    const started = await post('/core/update')
    assert.equal(started.statusCode, 202)
    assert.deepEqual(started.json(), { started: true })
    assert.deepEqual(made.runs, [[]])
    // While it runs: no second update, no restart by hand, no check.
    const running = refusal(409, 'ARGUS_UPDATE_RUNNING', 'an update is running already')
    assert.deepEqual((await post('/core/update')).json(), running)
    assert.equal((await post('/core/restart')).statusCode, 409)
    const during = await state(app, '?refresh=true')
    assert.equal(during.updating, true)
    assert.equal(during.checking, false)
    assert.equal(made.runs.length, 1)

    // It failed: nothing moved, so no restart, and the next ask checks again.
    made.finish('', 'argus: terminals 0.3.0 breaks the module contract (no): nothing was updated\n')
    const failed = await until(app, (answer) => !answer.updating, 'the update ended')
    assert.equal(failed.last?.ok, false)
    assert.equal(failed.last.error, 'terminals 0.3.0 breaks the module contract (no): nothing was updated')
    assert.equal(failed.last.restarted, false)
    assert.equal(made.restarts, 0)
    assert.equal(failed.checking, true)
    made.finish(JSON.stringify(report()))
    await until(app, (answer) => !answer.checking, 'the check after it ended')

    // It moved the core and a module: the server restarts, and says updating until it has.
    assert.equal((await post('/core/update')).statusCode, 202)
    made.finish(JSON.stringify(report({ dryRun: false })))
    await within(
      (async () => {
        // oxlint-disable-next-line no-await-in-loop -- a poll
        while (made.restarts === 0) await new Promise((resolve) => setTimeout(resolve, 5))
      })(),
      2000,
      'the server was restarted',
    )
    assert.equal(made.restarts, 1)
    const after = await state(app)
    assert.equal(after.updating, true)
    const moved = [
      { core: true, name: 'argus', from: '0.2.3 aaaaaaa', to: '0.2.4 bbbbbbb' },
      { core: false, name: 'terminals', from: '0.2.15', to: '0.2.18' },
    ]
    assert.deepEqual({ ...after.last, at: '' }, { at: '', ok: true, error: null, moved, restarted: true })
    assert.equal(fs.statSync(path.join(config.stateDir, 'update.json')).mode & 0o777, 0o600)
  } finally {
    await app.close()
  }

  // The server that starts next, from the same state folder, knows how the update ended.
  const next = fake()
  const again = await buildServer({ config, token: TOKEN, self: next.self })
  try {
    const answer = await state(again)
    assert.equal(answer.updating, false)
    assert.equal(answer.last?.ok, true)
    assert.equal(answer.last.moved.length, 2)
  } finally {
    await again.close()
  }
})

test('a restart is asked of the process once the answer is out', async () => {
  const made = fake()
  const app = await buildServer({ config: testConfig(), token: TOKEN, self: made.self })
  try {
    const reply = await app.inject({ method: 'POST', url: '/core/restart', headers: auth })
    assert.equal(reply.statusCode, 202)
    assert.deepEqual(reply.json(), { restarting: true })
    assert.equal(made.restarts, 1)
  } finally {
    await app.close()
  }
})
