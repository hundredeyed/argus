import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { test, afterEach } from 'node:test'

import type { FastifyInstance } from 'fastify'
import { Redis } from 'ioredis'
import pg from 'pg'

import type { Config } from '../src/config.ts'
import { buildServer } from '../src/server.ts'
import type { BuildOptions } from '../src/server.ts'
import {
  PG_URL,
  REDIS_URL,
  TOKEN,
  auth,
  get,
  needStores,
  refusal,
  status,
  testConfig,
  withStores,
  within,
} from './helpers.ts'

let apps: FastifyInstance[] = []

afterEach(async () => {
  for (const app of apps) await app.close()
  apps = []
})

// Closes an app the test itself must close, and takes it off the cleanup list so it is closed once.
async function closeNow(app: FastifyInstance): Promise<void> {
  apps = apps.filter((a) => a !== app)
  await app.close()
}

// The real modules folder, with the given config overrides.
async function start(overrides: Partial<Config> = {}, logger?: BuildOptions['logger']): Promise<FastifyInstance> {
  const app = await buildServer({
    config: testConfig({ modulesDir: path.resolve('modules'), ...overrides }),
    token: TOKEN,
    logger,
  })
  apps.push(app)
  return app
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: '127.0.0.1', port: 0 })
  return (app.server.address() as AddressInfo).port
}

const WAIT_MS = 2000

// Drops what notes keeps in the stores, through clients of the test's own, each given WAIT_MS to connect and answer.
async function resetStores(): Promise<void> {
  const client = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: WAIT_MS, query_timeout: WAIT_MS })
  try {
    await client.connect()
    await client.query('drop schema if exists notes cascade')
  } finally {
    await client.end()
  }
  const redis = new Redis(REDIS_URL, { connectTimeout: WAIT_MS, commandTimeout: WAIT_MS, retryStrategy: () => null })
  try {
    await redis.del('notes:count')
  } finally {
    redis.disconnect()
  }
}

function post(app: FastifyInstance, payload: unknown) {
  return app.inject({ method: 'POST', url: '/api/notes/', headers: auth, payload: payload as object })
}

test('with the default config hello runs and notes is failed', async () => {
  const app = await start()
  const s = await status(app)
  assert.deepEqual(s.hello, ['running', undefined])
  assert.deepEqual(s.notes, ['failed', 'needs postgres, which is not enabled'])
  assert.deepEqual((await get(app, '/api/hello/')).json(), { message: 'hello, world' })
  const r = await get(app, '/api/notes/')
  assert.equal(r.statusCode, 503)
  assert.deepEqual(r.json(), refusal(503, 'ARGUS_MODULE_FAILED', 'notes: needs postgres, which is not enabled'))
})

test('hello uses its greeting setting', async () => {
  const app = await start({ modules: { hello: { enabled: true, settings: { greeting: 'hi' } } } })
  assert.deepEqual((await get(app, '/api/hello/')).json(), { message: 'hi, world' })
})

test('hello fails at start when its greeting setting is not a string', async () => {
  for (const greeting of [42, null, ['hi'], { text: 'hi' }]) {
    const app = await start({ modules: { hello: { enabled: true, settings: { greeting } } } })
    assert.deepEqual(
      (await status(app)).hello,
      ['failed', 'invalid settings: "greeting" must be string'],
      JSON.stringify(greeting),
    )
  }
})

test('hello echoes text and binary over a WebSocket', async () => {
  const app = await start()
  const port = await listen(app)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/hello/echo`, ['argus', `argus-token.${TOKEN}`])
  ws.binaryType = 'arraybuffer'
  try {
    await within(
      new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => {
          resolve()
        })
        ws.addEventListener('error', () => {
          reject(new Error('the WebSocket did not open'))
        })
      }),
      WAIT_MS,
      'the WebSocket did not open',
    )
    assert.equal(ws.protocol, 'argus')
    const next = () =>
      within(
        new Promise<unknown>((resolve) => {
          ws.addEventListener(
            'message',
            (e) => {
              resolve(e.data)
            },
            { once: true },
          )
        }),
        WAIT_MS,
        'no message came back',
      )

    let reply = next()
    ws.send('ping')
    assert.equal(await reply, 'ping')

    reply = next()
    ws.send(new Uint8Array([0, 255, 7]))
    const data = await reply
    assert.ok(data instanceof ArrayBuffer, 'a binary message comes back as binary')
    assert.deepEqual([...new Uint8Array(data)], [0, 255, 7])
  } finally {
    ws.close()
  }
})

test('a WebSocket with the token in the Authorization header also connects', async () => {
  const app = await start()
  const port = await listen(app)
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/api/hello/echo',
    agent: false,
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      Authorization: `Bearer ${TOKEN}`,
    },
  })
  try {
    const statusCode = await within(
      new Promise<number>((resolve, reject) => {
        req.on('upgrade', (res, socket) => {
          socket.destroy()
          resolve(res.statusCode ?? 0)
        })
        req.on('response', (res) => {
          res.resume()
          reject(new Error(`no upgrade: status ${String(res.statusCode)}`))
        })
        req.on('error', reject)
        req.end()
      }),
      WAIT_MS,
      'no answer to the upgrade',
    )
    assert.equal(statusCode, 101)
  } finally {
    req.destroy()
  }
})

test('a WebSocket without the token is refused', async () => {
  const app = await start()
  const port = await listen(app)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/hello/echo`, ['argus'])
  try {
    const outcome = await within(
      new Promise<string>((resolve) => {
        ws.addEventListener('error', () => {
          resolve('error')
        })
        ws.addEventListener('open', () => {
          resolve('open')
        })
      }),
      WAIT_MS,
      'neither error nor open',
    )
    assert.equal(outcome, 'error')
  } finally {
    ws.close()
  }
})

test('notes stores, lists, greets and counts', needStores, async () => {
  await resetStores()
  const app = await start(withStores)
  assert.deepEqual((await status(app)).notes, ['running', undefined])

  const a = await post(app, { text: 'one' })
  assert.equal(a.statusCode, 201)
  assert.equal(a.json().text, 'one')
  assert.equal(typeof a.json().id, 'number')
  await post(app, { text: 'two' })

  const list = (await get(app, '/api/notes/')).json()
  assert.deepEqual(
    list.notes.map((n: { text: string }) => n.text),
    ['one', 'two'],
  )
  assert.equal(list.count, 2)
  assert.deepEqual((await get(app, '/api/notes/greet')).json(), { message: 'hello, notes' })

  assert.equal((await post(app, { text: '' })).statusCode, 400)
  assert.equal((await post(app, { text: 'x'.repeat(10_001) })).statusCode, 400)
  const refused = await post(app, {})
  assert.equal(refused.statusCode, 400)
  assert.deepEqual(refused.json(), {
    statusCode: 400,
    code: 'FST_ERR_VALIDATION',
    error: 'Bad Request',
    message: "body must have required property 'text'",
  })
  assert.equal((await get(app, '/api/notes/')).json().notes.length, 2, 'a refused body adds nothing')
})

test('a count key that does not hold a count is left out of the list, not failed on', needStores, async () => {
  await resetStores()
  const app = await start(withStores)
  assert.equal((await post(app, { text: 'one' })).statusCode, 201)
  await app.redis.set('notes:count', 'not a number')
  const r = await get(app, '/api/notes/')
  assert.equal(r.statusCode, 200)
  assert.deepEqual(Object.keys(r.json()), ['notes'])
  assert.equal(r.json().notes.length, 1)
})

test('with Postgres only, notes works without the count', needStores, async () => {
  await resetStores()
  const app = await start({ postgres: withStores.postgres })
  assert.equal((await post(app, { text: 'solo' })).statusCode, 201)
  const list = (await get(app, '/api/notes/')).json()
  assert.deepEqual(
    list.notes.map((n: { text: string }) => n.text),
    ['solo'],
  )
  assert.equal(Object.hasOwn(list, 'count'), false)
})

test('a Redis failure while counting still adds the note, with a warning', needStores, async () => {
  await resetStores()
  const lines: Record<string, unknown>[] = []
  const app = await start(withStores, {
    level: 'info',
    stream: {
      write: (line: string) => {
        lines.push(JSON.parse(line))
      },
    },
  })
  const redis = app.redis
  redis.incr = () => Promise.reject(new Error('redis is down'))
  try {
    const r = await post(app, { text: 'kept anyway' })
    assert.equal(r.statusCode, 201)
    assert.equal(r.json().text, 'kept anyway')
  } finally {
    delete (redis as Partial<typeof redis>).incr // the own property shadowed the prototype's method
  }
  assert.deepEqual(
    (await get(app, '/api/notes/')).json().notes.map((n: { text: string }) => n.text),
    ['kept anyway'],
  )
  const warning = lines.find((l) => l.level === 40 && l.module === 'notes')
  assert.equal(warning?.msg, 'note saved but not counted', JSON.stringify(warning))
  assert.ok(JSON.stringify(warning.err).includes('redis is down'), JSON.stringify(warning))
})

test('two servers starting at once on a fresh database both run notes', needStores, async () => {
  for (let round = 1; round <= 5; round++) {
    await resetStores()
    const pair = await Promise.all([start(withStores), start(withStores)])
    for (const app of pair) assert.deepEqual((await status(app)).notes, ['running', undefined], `round ${round}`)
    for (const app of pair) await closeNow(app)
  }
})

test('notes survives a restart: the table is created only once', needStores, async () => {
  await resetStores()
  const first = await start(withStores)
  assert.equal((await post(first, { text: 'kept' })).statusCode, 201)
  await closeNow(first)

  const second = await start(withStores)
  assert.deepEqual((await status(second)).notes, ['running', undefined])
  const list = (await get(second, '/api/notes/')).json()
  assert.deepEqual(
    list.notes.map((n: { text: string }) => n.text),
    ['kept'],
  )
  assert.equal(list.count, 1)
})
