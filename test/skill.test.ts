// What a module says about itself: its description, a description for every route, and GET /core/skill[/<module>].
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildServer } from '../src/server.ts'
import { TOKEN, UNAUTHORIZED, coreModules, get, makeModules, refusal, status, testConfig } from './helpers.ts'

test('a module route without a description fails the module, naming the route; the others run', async () => {
  const modulesDir = await makeModules({
    bare: {
      code: `export default async (app) => {
        app.get('/fine', { schema: { description: 'a test route' } }, async () => 'x')
        app.post('/items/:id', async () => 'x')
      }`,
    },
    good: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'ok') }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    assert.deepEqual(
      { ...(await status(app)) },
      {
        bare: ['failed', 'route POST /api/bare/items/:id has no schema.description: say what every endpoint does'],
        good: ['running', undefined],
      },
    )
    assert.equal((await get(app, '/api/good/')).body, 'ok')
    assert.equal((await get(app, '/api/bare/fine')).statusCode, 503)
  } finally {
    await app.close()
  }
})

test("a route's schema.agent says what AI agents may do with it; a wrong one fails the module", async () => {
  const modulesDir = await makeModules({
    marked: {
      code: `export default async (app) => {
        app.get('/items', { schema: { description: 'Lists the items.', agent: 'read' } }, async () => [])
        app.post('/items', { schema: { description: 'Adds an item.', agent: 'write' } }, async () => 'ok')
        app.delete('/items', { schema: { description: 'Deletes every item.' } }, async () => 'ok')
      }`,
    },
    wrong: {
      code: `export default async (app) => {
        app.get('/items', { schema: { description: 'Lists the items.', agent: 'yes' } }, async () => [])
      }`,
    },
    socket: {
      code: `export default async (app) => {
        app.get('/live', { websocket: true, schema: { description: 'Live items.', agent: 'read' } }, (s) => s.close())
      }`,
    },
  })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    assert.deepEqual(
      { ...(await status(app)) },
      {
        marked: ['running', undefined],
        socket: [
          'failed',
          'route GET /api/socket/live is a WebSocket and has schema.agent: an agent cannot hold a WebSocket',
        ],
        wrong: ['failed', 'route GET /api/wrong/items has schema.agent "yes": it is "read", "write" or absent'],
      },
    )
    const skill = (await get(app, '/core/skill/marked')).json()
    assert.deepEqual(
      skill.endpoints.map((e: { method: string; agent?: string }) => [e.method, e.agent]),
      [
        ['GET', 'read'],
        ['POST', 'write'],
        ['DELETE', undefined],
      ],
    )
  } finally {
    await app.close()
  }
})

test('a module whose package.json has no description is not loaded', async () => {
  const modulesDir = await makeModules({ quiet: { description: '  ' } })
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    assert.deepEqual(
      { ...(await status(app)) },
      {
        quiet: ['failed', 'package.json has no "description": say what the module does'],
      },
    )
  } finally {
    await app.close()
  }
})

test('GET /core/skill/<module> lists every endpoint once, with its description and schemas', async () => {
  const modulesDir = await makeModules({
    shop: {
      description: 'Sells things.',
      code: `export default async (app) => {
        app.get('/', { schema: { description: 'Lists the things.', response: { 200: { type: 'array' } } } }, async () => [])
        app.post('/:id', { schema: { description: 'Buys a thing.', params: { type: 'object', properties: { id: { type: 'string' } } } } }, async () => 'ok')
        app.get('/live', { websocket: true, schema: { description: 'Prices as they change.' } }, (socket) => socket.close())
      }`,
    },
    off: { description: 'Is switched off.' },
  })
  const app = await buildServer({
    config: testConfig({ modulesDir, modules: { off: { enabled: false, settings: {} } } }),
    token: TOKEN,
  })
  try {
    const shop = (await get(app, '/core/skill/shop')).json()
    assert.equal(shop.description, 'Sells things.')
    assert.equal(shop.state, 'running')
    assert.equal(shop.endpointsKnown, true)
    // The HEAD routes Fastify adds for each GET are not listed.
    assert.deepEqual(
      shop.endpoints.map((e: { method: string; url: string; description: string; websocket: boolean }) => [
        e.method,
        e.url,
        e.description,
        e.websocket,
      ]),
      [
        ['GET', '/api/shop/', 'Lists the things.', false],
        ['POST', '/api/shop/:id', 'Buys a thing.', false],
        ['GET', '/api/shop/live', 'Prices as they change.', true],
      ],
    )
    assert.deepEqual(shop.endpoints[0].schema, { response: { 200: { type: 'array' } } })
    assert.deepEqual(shop.endpoints[1].schema, { params: { type: 'object', properties: { id: { type: 'string' } } } })

    // A disabled module's code never ran: its endpoints are not known.
    const off = (await get(app, '/core/skill/off')).json()
    assert.deepEqual([off.state, off.endpointsKnown, off.endpoints], ['disabled', false, []])

    const unknown = await get(app, '/core/skill/nope')
    assert.equal(unknown.statusCode, 404)
    assert.deepEqual(unknown.json(), refusal(404, 'ARGUS_MODULE_UNKNOWN', 'no module named "nope"'))

    assert.deepEqual((await app.inject({ url: '/core/skill/shop' })).json(), UNAUTHORIZED)
  } finally {
    await app.close()
  }
})

test("GET /core/skill lists the core's endpoints, each described, and every module in a line", async () => {
  const app = await buildServer({
    config: testConfig({ modulesDir: coreModules() }),
    token: TOKEN,
  })
  try {
    const skill = (await get(app, '/core/skill')).json()
    assert.deepEqual(
      skill.endpoints.map((e: { method: string; url: string }) => `${e.method} ${e.url}`),
      [
        'GET /healthz',
        'GET /core/skill',
        'GET /core/skill/:module',
        'GET /core/status',
        'GET /core/requests',
        'GET /core/updates',
        'POST /core/update',
        'POST /core/restart',
      ],
    )
    for (const e of skill.endpoints) assert.ok(e.description.length > 20, e.url)
    assert.match(skill.description, /GET \/core\/skill\/<module>/)
    assert.deepEqual(
      skill.modules.map((m: { name: string; state: string; endpoints: number }) => [m.name, m.state, m.endpoints]),
      [
        ['hello', 'running', 2],
        ['notes', 'failed', 0],
      ],
    )
    assert.deepEqual((await app.inject({ url: '/core/skill' })).json(), UNAUTHORIZED)
  } finally {
    await app.close()
  }
})
