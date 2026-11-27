import assert from 'node:assert/strict'
import net from 'node:net'
import { test, afterEach } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import type { Redis } from 'ioredis'

import type { Config } from '../src/config.ts'
import { StartError } from '../src/errors.ts'
import { buildServer } from '../src/server.ts'
import { connectStores, storeAddress } from '../src/stores.ts'
import { PG_URL, TOKEN, auth, get, makeModules, needStores, status, testConfig, withStores, within } from './helpers.ts'

declare global {
  var __argusStoresAtClose: { pg: boolean; redis: boolean } | undefined
}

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

test('storeAddress gives the host and port only', () => {
  assert.equal(storeAddress('postgres://argus:s3cret@127.0.0.1:55432/argus', 5432), '127.0.0.1:55432')
  assert.equal(storeAddress('redis://127.0.0.1:56379', 6379), '127.0.0.1:56379')
  assert.equal(storeAddress('postgres://argus:s3cret@db.example/argus?password=x', 5432), 'db.example:5432')
  assert.equal(storeAddress('redis://:s3cret@[::1]', 6379), '[::1]:6379')
  assert.equal(storeAddress(' postgres://argus:s3cret@[::1]:55432/argus', 5432), '[::1]:55432')
})

test('an enabled Postgres that is unreachable stops the start', async () => {
  await assert.rejects(
    buildServer({
      config: testConfig({ postgres: { enabled: true, url: 'postgres://argus:pw@127.0.0.1:1/argus' } }),
      token: TOKEN,
    }),
    (e) =>
      e instanceof StartError && e.message.startsWith('postgres is enabled but cannot be reached at 127.0.0.1:1: '),
  )
})

test('an enabled Redis that is unreachable stops the start', async () => {
  const started = Date.now()
  await assert.rejects(
    buildServer({ config: testConfig({ redis: { enabled: true, url: 'redis://127.0.0.1:1' } }), token: TOKEN }),
    (e) => e instanceof StartError && e.message.startsWith('redis is enabled but cannot be reached at 127.0.0.1:1: '),
  )
  assert.ok(Date.now() - started < 6000, `rejected after ${Date.now() - started} ms`)
})

test('disabled stores are never contacted', async () => {
  const app = await buildServer({
    config: testConfig({
      postgres: { enabled: false, url: 'postgres://argus:pw@127.0.0.1:1/argus' },
      redis: { enabled: false, url: 'redis://127.0.0.1:1' },
    }),
    token: TOKEN,
  })
  apps.push(app)
  assert.equal(app.hasDecorator('pg'), false)
  assert.equal(app.hasDecorator('redis'), false)
})

test('enabled stores are decorated and listed', needStores, async () => {
  const app = await buildServer({ config: testConfig(withStores), token: TOKEN })
  apps.push(app)
  assert.equal((await app.pg.query('select 1 as n')).rows[0].n, 1)
  assert.equal(await app.redis.ping(), 'PONG')
  assert.deepEqual((await app.inject({ url: '/core/status', headers: auth })).json().stores, {
    postgres: true,
    redis: true,
  })
})

test('a module sees the stores and a store need is met', needStores, async () => {
  const modulesDir = await makeModules({
    db: {
      needs: { stores: ['postgres', 'redis'] },
      code: `export default async (app) => {
  app.get('/', { schema: { description: 'a test route' } }, async () => ({ pg: app.hasDecorator('pg'), redis: app.hasDecorator('redis') }))
}`,
    },
  })
  const app = await buildServer({ config: testConfig({ ...withStores, modulesDir }), token: TOKEN })
  apps.push(app)
  assert.deepEqual((await get(app, '/api/db/')).json(), { pg: true, redis: true })
  assert.deepEqual((await status(app)).db, ['running', undefined])
})

test('modules close before the stores', needStores, async () => {
  globalThis.__argusStoresAtClose = undefined
  const modulesDir = await makeModules({
    closer: {
      needs: { stores: ['postgres', 'redis'] },
      code: `export default async (app) => {
  app.addHook('onClose', async () => {
    const result = { pg: false, redis: false }
    try { await app.pg.query('select 1'); result.pg = true } catch {}
    try { result.redis = (await app.redis.ping()) === 'PONG' } catch {}
    globalThis.__argusStoresAtClose = result
  })
}`,
    },
  })
  const app = await buildServer({ config: testConfig({ ...withStores, modulesDir }), token: TOKEN })
  apps.push(app)
  assert.deepEqual((await status(app)).closer, ['running', undefined])
  await closeNow(app)
  assert.deepEqual(globalThis.__argusStoresAtClose, { pg: true, redis: true })
})

test('a store error after start is logged, not thrown', needStores, async () => {
  const lines: { level: number; msg: string; store?: string; reason?: string }[] = []
  const app = await buildServer({
    config: testConfig(withStores),
    token: TOKEN,
    logger: {
      level: 'info',
      stream: {
        write: (line: string) => {
          lines.push(JSON.parse(line))
        },
      },
    },
  })
  apps.push(app)
  assert.doesNotThrow(() => app.pg.pool.emit('error', new Error('boom-pg')))
  assert.doesNotThrow(() => app.redis.emit('error', new Error('boom-redis')))
  const errors = lines.filter((l) => l.level === 50 && l.msg === 'store error').map((l) => [l.store, l.reason])
  assert.deepEqual(errors, [
    ['postgres', 'boom-pg'],
    ['redis', 'boom-redis'],
  ])
})

test('a Postgres query gives up on getting a connection instead of waiting without end', needStores, async () => {
  const app = await buildServer({ config: testConfig(withStores), token: TOKEN })
  apps.push(app)
  assert.equal(app.pg.pool.options.connectionTimeoutMillis, 5000)
})

test('stores register with a very small module timeout', needStores, async () => {
  const app = await buildServer({ config: testConfig({ ...withStores, moduleTimeoutMs: 1 }), token: TOKEN })
  apps.push(app)
  assert.equal(await app.redis.ping(), 'PONG')
  assert.equal((await app.pg.query('select 1 as n')).rows[0].n, 1)
})

interface RedisProxy {
  url: string // with a password, to show the URL is never printed; the Docker Redis needs none and ignores it
  port: number
  open: () => number // connections through the proxy not yet closed
  cut: () => void // closes every connection through it, as a Redis going away would
  close: () => Promise<void>
}

// A port in front of the Docker Redis that counts the connections through it. With refuseAfterFirst, it forwards its
// first connection (the probe) and refuses every later one: a Redis that answers the probe and is gone after it. With
// cutAtQuit, a QUIT is not forwarded: every connection is closed instead, as a Redis going away at that moment would.
async function redisProxy(opts: { refuseAfterFirst?: boolean; cutAtQuit?: boolean } = {}): Promise<RedisProxy> {
  const sockets = new Set<net.Socket>()
  let open = 0
  const server = net.createServer((client) => {
    if (opts.refuseAfterFirst) server.close()
    open += 1
    const upstream = net.connect(56379, '127.0.0.1')
    sockets.add(client).add(upstream)
    client.on('close', () => {
      open -= 1
      upstream.destroy()
    })
    upstream.on('close', () => client.destroy())
    client.on('error', () => {})
    upstream.on('error', () => {})
    // Added before the pipe, so it sees each chunk first.
    if (opts.cutAtQuit)
      client.on('data', (chunk) => {
        if (/^\*1\r\n\$4\r\nquit\r\n/i.test(String(chunk))) cut()
      })
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  const cut = () => {
    for (const s of sockets) s.destroy()
  }
  return {
    url: `redis://:secret6@127.0.0.1:${port}`,
    port,
    open: () => open,
    cut,
    close: async () => {
      cut()
      if (server.listening) await new Promise((resolve) => server.close(resolve))
    },
  }
}

// Resolves once no connection through the proxy is open; fails after 1 s.
async function allClosed(proxy: RedisProxy): Promise<void> {
  const started = Date.now()
  while (proxy.open() > 0) {
    assert.ok(Date.now() - started < 1000, `${proxy.open()} connection(s) still open after 1 s`)
    await sleep(10)
  }
}

// The timeout: before the fix the start never settled.
test(
  'a store gone between its probe and its registration stops the start like a failed probe',
  { ...needStores, timeout: 15000 },
  async () => {
    const redis = await redisProxy({ refuseAfterFirst: true })
    try {
      const { port } = redis
      const started = Date.now()
      await rejectsWithout(
        'redis',
        redis.url,
        ['secret6'],
        new RegExp(
          `^redis is enabled but cannot be reached at 127\\.0\\.0\\.1:${port}: connect ECONNREFUSED 127\\.0\\.0\\.1:${port}$`,
        ),
      )
      assert.ok(Date.now() - started < 6000, `rejected after ${Date.now() - started} ms`)
      await allClosed(redis)
    } finally {
      await redis.close()
    }
  },
)

// The tests of the Redis client the core makes close the app themselves: the close must finish within 2 s and not fail.
async function closesCleanly(app: FastifyInstance): Promise<void> {
  apps = apps.filter((a) => a !== app)
  await within(app.close(), 2000, 'app.close() did not finish')
}

const redisOnly = (url: string): Partial<Config> => ({ redis: { enabled: true, url } })

// The exact messages show the store by host and port only, nothing else of a URL that holds a password. No natural
// registration failure quotes the URL or the password, so the masking of such a reason is shown by the probe's tests.
test('a Postgres plugin registration that fails is reported like a failed probe', needStores, async () => {
  // An app with a `pg` decorator that has a pool: @fastify/postgres refuses to register on it.
  const app = Fastify()
  app.decorate('pg', { pool: {} } as never)
  apps.push(app)
  const config = { postgres: { enabled: true, url: PG_URL }, redis: { enabled: false, url: '' } }
  await assert.rejects(connectStores(app, config), (e) => {
    assert.ok(e instanceof StartError, String(e))
    assert.equal(
      e.message,
      'postgres is enabled but cannot be reached at 127.0.0.1:55432: fastify-postgres has already been registered',
    )
    return true
  })
  await closesCleanly(app)
})

test(
  'a Redis plugin registration that fails is reported like a failed probe, and leaves no connection open',
  needStores,
  async () => {
    const redis = await redisProxy()
    // An app that already has a `redis` decorator (any truthy value): @fastify/redis refuses to register on it.
    const app = Fastify()
    app.decorate('redis', {} as never)
    apps.push(app)
    try {
      const config = { postgres: { enabled: false, url: '' }, redis: { enabled: true, url: redis.url } }
      await assert.rejects(connectStores(app, config), (e) => {
        assert.ok(e instanceof StartError, String(e))
        assert.equal(
          e.message,
          `redis is enabled but cannot be reached at 127.0.0.1:${redis.port}: @fastify/redis has already been registered`,
        )
        return true
      })
      await closesCleanly(app)
      await allClosed(redis)
    } finally {
      await redis.close()
    }
  },
)

test("the core closes its Redis client at a normal stop, after the modules' onClose hooks", needStores, async () => {
  const redis = await redisProxy()
  try {
    globalThis.__argusStoresAtClose = undefined
    const modulesDir = await makeModules({
      closer: {
        needs: { stores: ['redis'] },
        code: `export default async (app) => {
  app.addHook('onClose', async () => { globalThis.__argusStoresAtClose = { pg: false, redis: (await app.redis.ping()) === 'PONG' } })
}`,
      },
    })
    const app = await buildServer({ config: testConfig({ ...redisOnly(redis.url), modulesDir }), token: TOKEN })
    apps.push(app)
    assert.equal(await app.redis.ping(), 'PONG')
    assert.equal(redis.open(), 1, "the probe has closed; the core's client is open")
    await closesCleanly(app)
    assert.deepEqual(globalThis.__argusStoresAtClose, { pg: false, redis: true })
    await allClosed(redis)
  } finally {
    await redis.close()
  }
})

test(
  'the core closes its Redis client at a stop after Redis went away, with a command waiting',
  needStores,
  async () => {
    const redis = await redisProxy()
    try {
      const app = await buildServer({ config: testConfig(redisOnly(redis.url)), token: TOKEN })
      apps.push(app)
      assert.equal(await app.redis.ping(), 'PONG')
      await redis.close() // gone for good: the client reconnects in vain
      const started = Date.now()
      while (app.redis.status === 'ready') {
        assert.ok(Date.now() - started < 1000, 'the client did not notice Redis went away')
        await sleep(10)
      }
      // Queued until Redis is back; a QUIT would queue behind it and the close would wait forever.
      const waiting = app.redis.get('anything').then(
        () => 'answered',
        () => 'rejected',
      )
      await closesCleanly(app)
      assert.equal(await waiting, 'rejected')
    } finally {
      await redis.close()
    }
  },
)

const pendingTimeouts = (): number => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length

test('a QUIT that fails because Redis went away under it leaves no timer behind', needStores, async (t) => {
  const redis = await redisProxy({ cutAtQuit: true })
  try {
    const app = await buildServer({ config: testConfig(redisOnly(redis.url)), token: TOKEN })
    apps.push(app)
    assert.equal(await app.redis.ping(), 'PONG')
    const client: Redis = app.redis // the FastifyRedis type's index signature hides quit from mock.method's types
    const quit = t.mock.method(client, 'quit')
    const before = pendingTimeouts()
    await closesCleanly(app)
    assert.equal(quit.mock.callCount(), 1)
    await assert.rejects(quit.mock.calls[0]?.result as Promise<unknown>, /^Error: Connection is closed\.$/)
    assert.equal(app.redis.status, 'end')
    assert.equal(pendingTimeouts(), before, 'nothing holds the event loop after the close')
  } finally {
    await redis.close()
  }
})

test('the core closes its Redis client when the start is refused after the stores', needStores, async () => {
  const redis = await redisProxy()
  try {
    const modulesDir = await makeModules({
      bad: {
        code: `export default async (app) => { app.post('/', { schema: { description: 'a test route', body: { type: 'nope' } } }, async () => 'x') }`,
      },
    })
    await assert.rejects(buildServer({ config: testConfig({ ...redisOnly(redis.url), modulesDir }), token: TOKEN }), {
      code: 'FST_ERR_SCH_VALIDATION_BUILD',
    })
    await allClosed(redis)
  } finally {
    await redis.close()
  }
})

test('storeAddress refuses what is not a valid URL', () => {
  assert.equal(storeAddress('postgres://argus:pa/ss@127.0.0.1:1/argus', 5432), null)
  assert.equal(storeAddress('not a url', 5432), null)
  // Parses, but the "@" shows a password the parser read as a port and a path.
  assert.equal(storeAddress('postgres://argus:123/ss@127.0.0.1:1/argus', 5432), null)
})

const NOT_VALID = (store: string): RegExp =>
  new RegExp(
    `^${store} is enabled but its url is not a valid URL; ` +
      'write special characters in the password percent-encoded, for example @ as %40$',
  )

// The start fails with a StartError whose message holds none of the secrets.
async function rejectsWithout(
  store: 'postgres' | 'redis',
  url: string,
  secrets: string[],
  message: RegExp,
): Promise<void> {
  await assert.rejects(buildServer({ config: testConfig({ [store]: { enabled: true, url } }), token: TOKEN }), (e) => {
    assert.ok(e instanceof StartError, String(e))
    for (const secret of secrets) assert.ok(!e.message.includes(secret), `${JSON.stringify(secret)} in: ${e.message}`)
    assert.match(e.message, message)
    return true
  })
}

test('a store url that is not a valid URL stops the start without echoing it', async () => {
  for (const c of ['/', '#', '?']) {
    await rejectsWithout(
      'postgres',
      `postgres://argus:pa${c}secret9@127.0.0.1:1/argus`,
      ['secret9', `pa${c}`],
      NOT_VALID('postgres'),
    )
    await rejectsWithout('redis', `redis://:pa${c}secret9@127.0.0.1:1`, ['secret9', `pa${c}`], NOT_VALID('redis'))
  }
  await rejectsWithout('postgres', 'postgres://argus:123/secret9@127.0.0.1:1/argus', ['secret9'], NOT_VALID('postgres'))
})

test('an unreachable store is named by host and port only', async () => {
  // [store, url, address printed, parts of the url that must not be printed]
  const cases: ['postgres' | 'redis', string, string, string[]][] = [
    ['postgres', 'postgres://user5:secret8@127.0.0.1:1/argus', '127.0.0.1:1', ['user5', 'secret8', 'argus']],
    ['redis', 'redis://user5:secret8@127.0.0.1:1/0', '127.0.0.1:1', ['user5', 'secret8']],
    [
      'postgres',
      'postgres://user5:secret8@127.0.0.1:1/argus?password=secret9',
      '127.0.0.1:1',
      ['user5', 'secret8', 'secret9'],
    ],
    ['redis', 'redis://:secret8@127.0.0.1:1?password=secret9', '127.0.0.1:1', ['secret8', 'secret9']],
    ['postgres', 'postgres://user5@127.0.0.1:1/argus?password=Qz#secret9', '127.0.0.1:1', ['user5', 'Qz', 'secret9']],
    ['postgres', 'postgres://user5@127.0.0.1:1/argus?password=Qz&secret9', '127.0.0.1:1', ['user5', 'Qz', 'secret9']],
    ['redis', 'redis://127.0.0.1:1?password=Qz#secret9', '127.0.0.1:1', ['Qz', 'secret9']],
    ['redis', 'redis://127.0.0.1:1?password=Qz&secret9', '127.0.0.1:1', ['Qz', 'secret9']],
    ['postgres', ' postgres://user5:secret8@127.0.0.1:1/argus', '127.0.0.1:1', ['user5', 'secret8', 'argus']],
    ['redis', ' redis://user5:secret8@127.0.0.1:1', '127.0.0.1:1', ['user5', 'secret8']],
    ['postgres', 'postgres://user5:secret8@[::1]:1/argus', '[::1]:1', ['user5', 'secret8', 'argus']],
    ['redis', 'redis://user5:secret8@[::1]:1', '[::1]:1', ['user5', 'secret8']],
    ['postgres', 'postgres://user5:secret8@127.0.0.1/argus', '127.0.0.1:5432', ['user5', 'secret8', 'argus']],
    ['redis', 'redis://user5:secret8@127.0.0.1', '127.0.0.1:6379', ['user5', 'secret8']],
  ]
  for (const [store, url, address, hidden] of cases) {
    const head = new RegExp(`^${store} is enabled but cannot be reached at ${address.replace(/[.[\]]/g, '\\$&')}: `)
    await rejectsWithout(store, url, [...hidden, '?', '#'], head)
  }
})

test('a failure reason that quotes the password is masked', needStores, async () => {
  // The user name equals the password, and Postgres names the user when it refuses the password.
  await rejectsWithout(
    'postgres',
    'postgres://secret7:secret7@127.0.0.1:55432/argus',
    ['secret7'],
    /^postgres is enabled but cannot be reached at 127\.0\.0\.1:55432: password authentication failed for user "\*\*\*"$/,
  )
})

test('a secret shorter than 4 characters is not masked in the reason', needStores, async () => {
  // Masking "ed" would mangle "failed" and show where the secret occurs.
  await rejectsWithout(
    'postgres',
    'postgres://ted:ed@127.0.0.1:55432/argus',
    [],
    /^postgres is enabled but cannot be reached at 127\.0\.0\.1:55432: password authentication failed for user "ted"$/,
  )
})

test('a raw @ outside the user info makes the url not valid', async () => {
  for (const c of ['/', '?', '#']) {
    await rejectsWithout(
      'postgres',
      `postgres://argus:Xy@z${c}secret9@127.0.0.1:55432/argus`,
      ['secret9', 'Xy'],
      NOT_VALID('postgres'),
    )
    await rejectsWithout('redis', `redis://:Xy@z${c}secret9@127.0.0.1:56379`, ['secret9', 'Xy'], NOT_VALID('redis'))
  }
  await rejectsWithout('postgres', 'postgres://argus:ab@127.0.0.1:1#secret9@h', ['secret9'], NOT_VALID('postgres'))
})

test('a percent-encoded @ is accepted', () => {
  assert.equal(storeAddress('postgres://argus:Xy%40z%2Fsecret9@127.0.0.1:55432/argus', 5432), '127.0.0.1:55432')
  assert.equal(storeAddress('redis://:Xy%40z@127.0.0.1:56379', 6379), '127.0.0.1:56379')
  assert.equal(
    storeAddress('postgres://argus:pw@127.0.0.1:55432/argus?application_name=me%40x', 5432),
    '127.0.0.1:55432',
  )
})
