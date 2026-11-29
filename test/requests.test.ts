import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import type { RequestEntry } from '../src/requests.ts'
import { buildServer } from '../src/server.ts'
import { TOKEN, UNAUTHORIZED, auth, makeModules, testConfig } from './helpers.ts'

// A module with a route of its own and one that calls another route of the server from inside it.
const ECHO = `
export default async (app) => {
  app.get('/hi', { schema: { description: 'Says hi.' } }, async () => ({ hi: true }))
  app.post('/ask', { schema: { description: 'Asks the status from inside the server.' } }, async () => {
    const reply = await app.argus.inject({ method: 'GET', url: '/core/status?from=inside' })
    return { status: reply.statusCode }
  })
}`

async function start(): Promise<FastifyInstance> {
  const modulesDir = await makeModules({ echo: { code: ECHO } })
  return buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
}

async function kept(app: FastifyInstance): Promise<RequestEntry[]> {
  const reply = await app.inject({ url: '/core/requests', headers: auth })
  assert.equal(reply.statusCode, 200)
  return reply.json<{ entries: RequestEntry[] }>().entries
}

const brief = (entries: RequestEntry[]) => entries.map((e) => [e.method, e.path, e.module, e.status])

test('the requests the server answered, newest first, without their queries', async () => {
  const app = await start()
  try {
    const before = Date.now()
    await app.inject({ url: '/api/echo/hi?token=secret&x=1', headers: auth })
    await app.inject({ url: '/core/status', headers: auth })
    const entries = await kept(app)
    assert.deepEqual(brief(entries), [
      ['GET', '/core/status', null, 200],
      ['GET', '/api/echo/hi', 'echo', 200],
    ])
    for (const entry of entries) {
      assert.match(entry.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
      assert.ok(Date.parse(entry.at) >= before - 1000 && Date.parse(entry.at) <= Date.now())
      assert.equal(typeof entry.ms, 'number')
      assert.ok(entry.ms >= 0 && entry.ms < 5000)
      assert.deepEqual(Object.keys(entry), ['at', 'method', 'path', 'module', 'status', 'ms'])
    }
    assert.equal(JSON.stringify(entries).includes('secret'), false)
  } finally {
    await app.close()
  }
})

test('a refused request, one no route matches and one made from inside are kept like any other', async () => {
  const app = await start()
  try {
    await app.inject({ url: '/api/echo/hi' })
    await app.inject({ url: '/api/echo/hi', headers: { authorization: 'Bearer wrong-token-value' } })
    await app.inject({ url: '/nope?why=not', headers: auth })
    await app.inject({ url: '/api/absent/thing', headers: auth })
    await app.inject({ method: 'DELETE', url: '/core/requests', headers: auth })
    await app.inject({ url: '/%zz', headers: auth })
    await app.inject({ method: 'POST', url: '/api/echo/ask', headers: auth })
    const entries = await kept(app)
    assert.deepEqual(brief(entries), [
      ['POST', '/api/echo/ask', 'echo', 200],
      // The request the module made, answered before the module's own was.
      ['GET', '/core/status', null, 200],
      ['GET', '/%zz', null, 400],
      ['DELETE', '/core/requests', null, 404],
      ['GET', '/api/absent/thing', 'absent', 404],
      ['GET', '/nope', null, 404],
      ['GET', '/api/echo/hi', 'echo', 401],
      ['GET', '/api/echo/hi', 'echo', 401],
    ])
    assert.equal(JSON.stringify(entries).includes('wrong-token-value'), false)
    assert.equal(JSON.stringify(entries).includes(TOKEN), false)
  } finally {
    await app.close()
  }
})

test('the log itself and the health check are not kept, and the log needs the token', async () => {
  const app = await start()
  try {
    assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200)
    assert.equal((await app.inject({ url: '/healthz?probe=1' })).statusCode, 200)
    const refused = await app.inject({ url: '/core/requests' })
    assert.equal(refused.statusCode, 401)
    assert.deepEqual(refused.json(), UNAUTHORIZED)
    assert.deepEqual(await kept(app), [])
    assert.deepEqual(await kept(app), [])
    const skill = await app.inject({ url: '/core/skill', headers: auth })
    const listed = skill.json<{ endpoints: { url: string; description: string }[] }>().endpoints
    assert.ok(listed.some((endpoint) => endpoint.url === '/core/requests' && endpoint.description !== ''))
  } finally {
    await app.close()
  }
})

test('the 1001st request drops the oldest', async () => {
  const app = await start()
  try {
    for (let n = 0; n < 1000; n++) await app.inject({ url: `/n/${String(n)}`, headers: auth })
    const full = await kept(app)
    assert.equal(full.length, 1000)
    assert.equal(full[0]?.path, '/n/999')
    assert.equal(full.at(-1)?.path, '/n/0')
    await app.inject({ url: '/n/1000', headers: auth })
    await app.inject({ url: '/n/1001', headers: auth })
    const after = await kept(app)
    assert.equal(after.length, 1000)
    assert.deepEqual(
      after.slice(0, 3).map((entry) => entry.path),
      ['/n/1001', '/n/1000', '/n/999'],
    )
    assert.equal(after.at(-1)?.path, '/n/2')
  } finally {
    await app.close()
  }
})
