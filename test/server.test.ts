import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import type { FastifyInstance, FastifyRequest, HTTPMethods, InjectOptions } from 'fastify'

import { buildServer } from '../src/server.ts'
import { TOKEN, UNAUTHORIZED, auth, makeModules, testConfig, within } from './helpers.ts'

// Writes the raw request on a fresh connection and resolves with everything the server sent until it closed (or 2 s).
async function rawExchange(port: number, request: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  let timer: NodeJS.Timeout | undefined
  try {
    await within(once(socket, 'connect'), 2000, 'no connection')
    let answer = ''
    socket.setEncoding('utf8').on('data', (d: string) => {
      answer += d
    })
    socket.write(request)
    await Promise.race([
      once(socket, 'close'),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 2000)
      }),
    ])
    return answer
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}

// Runs the test body against the app, then closes the app, giving the close 2 s. The body's error, if any, is the
// test's error; only after a body that passed does a close that failed or did not finish fail the test.
async function thenClosesWithin2s(app: FastifyInstance, body: () => Promise<void>): Promise<void> {
  let failure: { err: unknown } | undefined
  try {
    await body()
  } catch (err) {
    failure = { err }
  }
  const closed = within(app.close(), 2000, 'app.close() did not finish')
  if (failure !== undefined) {
    await closed.catch(() => {})
    throw failure.err
  }
  await closed
}

test('starts with no stores and an empty modules folder', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    const r = await app.inject({ url: '/core/status', headers: auth })
    assert.equal(r.statusCode, 200)
    assert.deepEqual(r.json(), { version: '0.2.6', stores: { postgres: false, redis: false }, modules: [] })
  } finally {
    await app.close()
  }
})

test('app.argus.inject calls a route from inside the server, with the token the module never sees', async () => {
  const modulesDir = await makeModules({
    target: {
      code: `export default async (app) => {
        app.get('/', { schema: { description: 'a test route' } }, async (request) => ({ auth: request.headers.authorization !== undefined }))
      }`,
    },
    caller: {
      code: `export default async (app) => {
        app.get('/inside', { schema: { description: 'a test route' } }, async () => {
          const r = await app.argus.inject({ method: 'GET', url: '/api/target/' })
          return { status: r.statusCode, body: r.json() }
        })
        app.get('/plain', { schema: { description: 'a test route' } }, async () => (await app.inject({ method: 'GET', url: '/api/target/' })).statusCode)
      }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const inside = await app.inject({ method: 'GET', url: '/api/caller/inside', headers: auth })
    assert.deepEqual(inside.json(), { status: 200, body: { auth: true } })
    const plain = await app.inject({ method: 'GET', url: '/api/caller/plain', headers: auth })
    assert.equal(plain.body, '401', 'a plain inject carries no token')
  } finally {
    await app.close()
  }
})

test('a module that calls app.argus.inject while the server starts does not stop the modules after it', async () => {
  // Fastify's inject starts the server when it has not started, and nothing can be registered after that: the call
  // waits for the modules instead.
  const modulesDir = await makeModules({
    early: {
      code: `export default async (app) => {
        let answer = 'none yet'
        app.argus.inject({ method: 'GET', url: '/api/late/' }).then((r) => { answer = r.statusCode }, (err) => { answer = String(err) })
        app.get('/', { schema: { description: 'a test route' } }, async () => ({ answer }))
      }`,
    },
    late: {
      code: `export default async (app) => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        app.get('/', { schema: { description: 'a test route' } }, async () => 'late')
      }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const late = await app.inject({ method: 'GET', url: '/api/late/', headers: auth })
    assert.equal(late.statusCode, 200, 'the module after it runs')
    const early = await app.inject({ method: 'GET', url: '/api/early/', headers: auth })
    assert.deepEqual(
      early.json(),
      { answer: 200 },
      'the call made during the start was answered once the modules had started',
    )
  } finally {
    await app.close()
  }
})

test('/healthz is open', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    const r = await app.inject({ url: '/healthz' })
    assert.equal(r.statusCode, 200)
    assert.deepEqual(r.json(), { status: 'ok' })
  } finally {
    await app.close()
  }
})

test('everything else needs the token', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    const cases: [HTTPMethods, string][] = [
      ['GET', '/core/status'],
      ['GET', '/nope'],
      ['POST', '/api/x/y'],
      ['HEAD', '/core/status'],
      ['OPTIONS', '/core/status'],
      ['HEAD', '/healthz'],
      ['POST', '/healthz'],
      ['OPTIONS', '/healthz'],
    ]
    for (const [method, url] of cases) {
      const r = await app.inject({ method, url })
      assert.equal(r.statusCode, 401, `${method} ${url}`)
      if (method !== 'HEAD') {
        assert.deepEqual(r.json(), UNAUTHORIZED)
      }
    }
  } finally {
    await app.close()
  }
})

test('a WebSocket upgrade to /healthz needs the token', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const answer = await rawExchange(
      port,
      [
        'GET /healthz HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
        '',
        '',
      ].join('\r\n'),
    )
    assert.match(answer, /^HTTP\/1\.1 401 /)
    assert.ok(answer.includes('"code":"ARGUS_UNAUTHORIZED"'), answer)
  } finally {
    await app.close()
  }
})

test('the subprotocol token opens a real upgrade only, not a plain request that sends an Upgrade header', async () => {
  const modulesDir = await makeModules({
    ws: {
      code: `export default async (app) => { app.get('/', { websocket: true, schema: { description: 'a test route' } }, (socket) => socket.send('hi')) }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  let ws: WebSocket | undefined
  try {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const plain = await rawExchange(
      port,
      [
        'GET /core/status HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: close',
        'Upgrade: websocket',
        `Sec-WebSocket-Protocol: argus, argus-token.${TOKEN}`,
        '',
        '',
      ].join('\r\n'),
    )
    assert.match(plain, /^HTTP\/1\.1 401 /)
    assert.ok(plain.includes(JSON.stringify(UNAUTHORIZED)), plain)

    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws/`, [`argus-token.${TOKEN}`, 'argus'])
    ws = socket
    const first = await within(
      new Promise<string>((resolve, reject) => {
        socket.addEventListener('message', (e) => {
          resolve(String(e.data))
        })
        socket.addEventListener('error', () => {
          reject(new Error('the WebSocket did not open'))
        })
      }),
      2000,
      'no message',
    )
    assert.equal(first, 'hi')
    assert.equal(socket.protocol, 'argus')
  } finally {
    ws?.close()
    await app.close()
  }
})

test("a malformed URL needs the token first, then gets Fastify's own 400", async () => {
  const modulesDir = await makeModules({
    hello: {
      code: `export default async (app) => { app.get('/:id', { schema: { description: 'a test route' } }, async () => 'x') }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    for (const url of ['/%zz', '/api/hello/%zz']) {
      for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
        const r = await app.inject({ url, headers })
        assert.equal(r.statusCode, 401, url)
        assert.deepEqual(r.json(), UNAUTHORIZED)
      }
      const r = await app.inject({ url, headers: auth })
      assert.equal(r.statusCode, 400, url)
      assert.equal(r.json().code, 'FST_ERR_BAD_URL')
    }

    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const refused = await fetch(`http://127.0.0.1:${port}/api/hello/%zz`, { signal: AbortSignal.timeout(2000) })
    assert.equal(refused.status, 401)
    assert.deepEqual(await refused.json(), UNAUTHORIZED)
    const bad = await fetch(`http://127.0.0.1:${port}/api/hello/%zz`, {
      headers: auth,
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(bad.status, 400)
    assert.equal(((await bad.json()) as { code: string }).code, 'FST_ERR_BAD_URL')
  } finally {
    await app.close()
  }
})

test('a WebSocket upgrade to a malformed URL is answered, cut, and does not keep the server from closing', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  await thenClosesWithin2s(app, async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const upgrade = (extra: string) =>
      rawExchange(
        port,
        [
          'GET /%zz HTTP/1.1',
          'Host: 127.0.0.1',
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
          extra,
          '',
          '',
        ].join('\r\n'),
      )
    const started = Date.now()
    const withBearer = await upgrade(`Authorization: Bearer ${TOKEN}`)
    assert.match(withBearer, /^HTTP\/1\.1 400 /)
    assert.ok(withBearer.includes('"code":"FST_ERR_BAD_URL"'), withBearer)
    // A real upgrade may carry the token as a subprotocol entry, beside a second protocol.
    const withProtocol = await upgrade(`Sec-WebSocket-Protocol: argus, argus-token.${TOKEN}`)
    assert.match(withProtocol, /^HTTP\/1\.1 400 /)
    assert.ok(withProtocol.includes('"code":"FST_ERR_BAD_URL"'), withProtocol)
    const withoutToken = await upgrade('Sec-WebSocket-Protocol: argus')
    assert.match(withoutToken, /^HTTP\/1\.1 401 /)
    assert.ok(withoutToken.endsWith(JSON.stringify(UNAUTHORIZED)), withoutToken)
    assert.ok(Date.now() - started < 1500, 'the server closed all three sockets itself')
  })
})

test("every framework error needs the token first; with it, the error gets Fastify's own answer", async () => {
  const modulesDir = await makeModules({
    p: {
      code: `export default async (app) => { app.get('/item/:id', { schema: { description: 'a test route' } }, async () => 'x') }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const long = 'x'.repeat(101) // longer than maxParamLength
    // Without the token, a parametric route and a path matching no route answer alike: nothing tells which exist.
    for (const url of [`/api/p/item/${long}`, `/api/p/nosuch/${long}`]) {
      for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
        const r = await app.inject({ url, headers })
        assert.equal(r.statusCode, 401, url)
        assert.deepEqual(r.json(), UNAUTHORIZED)
      }
    }
    const r = await app.inject({ url: `/api/p/item/${long}`, headers: auth })
    assert.equal(r.statusCode, 414)
    assert.equal(r.json().code, 'FST_ERR_MAX_PARAM_LENGTH')
  } finally {
    await app.close()
  }
})

test("an unknown path with the token gets Fastify's own 404", async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  try {
    const r = await app.inject({ url: '/nope', headers: auth })
    assert.equal(r.statusCode, 404)
    assert.deepEqual(r.json(), { message: 'Route GET:/nope not found', error: 'Not Found', statusCode: 404 })
  } finally {
    await app.close()
  }
})

test('a refused WebSocket upgrade does not keep the server from closing', async () => {
  const app = await buildServer({ config: testConfig(), token: TOKEN })
  await thenClosesWithin2s(app, async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const ws = new WebSocket(`ws://127.0.0.1:${port}/core/status`)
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
        2000,
        'neither error nor open',
      )
      assert.equal(outcome, 'error')
    } finally {
      ws.close()
    }
  })
})

// What a module's routes do with a request that goes wrong.
const FAILING = `
export default async (app) => {
  const body = { type: 'object', required: ['text'], properties: { text: { type: 'string' } } }
  app.post('/checked', { schema: { description: 'a test route', body } }, async () => ({ ok: true }))
  app.get('/boom', { schema: { description: 'a test route' } }, async () => { throw new Error('relation "secret_table" does not exist') })
  app.get('/text', { schema: { description: 'a test route' } }, async () => { throw 'just text' })
  app.get('/busy', { schema: { description: 'a test route' } }, async () => { const e = new Error('pool detail'); e.statusCode = 503; throw e })
  app.get('/teapot', { schema: { description: 'a test route' } }, async () => { const e = new Error('no coffee'); e.statusCode = 418; throw e })
  app.get('/forbidden', { schema: { description: 'a test route' } }, async (request, reply) => { reply.code(403); throw new Error('not yours') })
}`

test("errors in a module's route get Fastify's own answer, and a server fault keeps its detail in the log", async () => {
  const lines: { level: number; msg: string; err?: { message?: string } }[] = []
  const app = await buildServer({
    config: testConfig({ modulesDir: await makeModules({ m: { code: FAILING } }) }),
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
  try {
    const answer = async (opts: InjectOptions): Promise<unknown> =>
      (await app.inject({ ...opts, headers: { ...auth, ...opts.headers } })).json()

    // The caller's fault: Fastify's answer as it is, message included.
    assert.deepEqual(await answer({ method: 'POST', url: '/api/m/checked', payload: {} }), {
      statusCode: 400,
      code: 'FST_ERR_VALIDATION',
      error: 'Bad Request',
      message: "body must have required property 'text'",
    })
    assert.deepEqual(await answer({ url: '/api/m/teapot' }), {
      statusCode: 418,
      error: "I'm a Teapot",
      message: 'no coffee',
    })
    assert.deepEqual(await answer({ url: '/api/m/forbidden' }), {
      statusCode: 403,
      error: 'Forbidden',
      message: 'not yours',
    })

    // A fault in the server: the same shape, but the caller learns nothing of it; the log holds it.
    for (const url of ['/api/m/boom', '/api/m/text']) {
      assert.deepEqual(
        await answer({ url }),
        { statusCode: 500, error: 'Internal Server Error', message: 'internal error' },
        url,
      )
    }
    assert.deepEqual(await answer({ url: '/api/m/busy' }), {
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'internal error',
    })
    const logged = lines.filter((l) => l.level === 50 && l.msg === 'request failed')
    assert.deepEqual(
      logged.map((l) => l.err?.message),
      ['relation "secret_table" does not exist', undefined, 'pool detail'],
    )
  } finally {
    await app.close()
  }
})

test('a module that sets its own error handler answers its own errors its own way', async () => {
  const modulesDir = await makeModules({
    own: {
      code: `export default async (app) => {
        app.setErrorHandler((error, request, reply) => reply.code(409).send({ mine: error.message }))
        app.get('/boom', { schema: { description: 'a test route' } }, async () => { throw new Error('boom') })
      }`,
    },
    other: {
      code: `export default async (app) => { app.get('/boom', { schema: { description: 'a test route' } }, async () => { throw new Error('boom') }) }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const own = await app.inject({ url: '/api/own/boom', headers: auth })
    assert.deepEqual([own.statusCode, own.json()], [409, { mine: 'boom' }])
    const other = await app.inject({ url: '/api/other/boom', headers: auth })
    assert.equal(other.statusCode, 500)
    assert.equal(other.json().message, 'internal error')
    // The module's handler is for its routes' errors; the core's refusal does not pass through it.
    const refused = await app.inject({ url: '/api/own/boom' })
    assert.deepEqual([refused.statusCode, refused.json()], [401, UNAUTHORIZED])
  } finally {
    await app.close()
  }
})

test("a module's response schema for errors, written for Fastify's error shape, fits the core's refusals too", async () => {
  // The schema the Fastify docs and the skill show for error answers. It lists no "code", so that field is left out.
  const shaped = `{ schema: { description: 'a test route', response: {
    '4xx': { type: 'object', properties: { statusCode: { type: 'integer' }, error: { type: 'string' }, message: { type: 'string' } } },
    '5xx': { type: 'object', properties: { statusCode: { type: 'integer' }, error: { type: 'string' }, message: { type: 'string' } } },
  } } }`
  const modulesDir = await makeModules({
    ok: { code: `export default async (app) => { app.get('/', ${shaped}, async () => ({ ok: true })) }` },
    failed: {
      code: `export default async (app) => { app.get('/', ${shaped}, async () => ({ ok: true })); throw new Error('boom') }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const refused = await app.inject({ url: '/api/ok/' })
    assert.deepEqual(
      [refused.statusCode, refused.json()],
      [401, { statusCode: 401, error: 'Unauthorized', message: 'missing or wrong token' }],
    )
    const closed = await app.inject({ url: '/api/failed/', headers: auth })
    assert.deepEqual(
      [closed.statusCode, closed.json()],
      [503, { statusCode: 503, error: 'Service Unavailable', message: 'failed: start failed: boom' }],
    )
  } finally {
    await app.close()
  }
})

test('the token is redacted from the log even when a logger option adds the request headers to it', async () => {
  let log = ''
  const app = await buildServer({
    config: testConfig(),
    token: TOKEN,
    logger: {
      level: 'info',
      redact: ['ownSecret'], // the caller's own redaction is kept
      serializers: { req: (request: FastifyRequest) => ({ url: request.url, headers: request.headers }) },
      stream: {
        write: (line: string) => {
          log += line
        },
      },
    },
  })
  try {
    const headers = { ...auth, 'sec-websocket-protocol': `argus-token.${TOKEN}, chat`, 'x-kept': 'visible' }
    assert.equal((await app.inject({ url: '/core/status', headers })).statusCode, 200)
    assert.ok(log.includes('visible'), 'the headers are in the log')
    assert.ok(log.includes('[Redacted]'))
    assert.ok(!log.includes(TOKEN), 'the token is not')
    app.log.info({ ownSecret: 'hide-me', shown: 'show-me' }, 'a line of the caller')
    assert.ok(log.includes('show-me') && !log.includes('hide-me'), "the caller's own redaction still applies")
  } finally {
    await app.close()
  }
})
