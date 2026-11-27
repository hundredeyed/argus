import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, beforeEach, afterEach } from 'node:test'

import type { FastifyInstance } from 'fastify'

import type { Config } from '../src/config.ts'
import { buildServer } from '../src/server.ts'
import type { BuildOptions } from '../src/server.ts'
import { TOKEN, byText, get, makeModules, refusal, status, testConfig, within } from './helpers.ts'
import type { ModuleSpec } from './helpers.ts'

declare global {
  var __argusImported: string[]
  var __argusClosed: string[]
}

let apps: FastifyInstance[] = []

beforeEach(() => {
  globalThis.__argusImported = []
  globalThis.__argusClosed = []
})

afterEach(async () => {
  for (const app of apps) await app.close()
  apps = []
})

async function start(
  specs: Record<string, ModuleSpec>,
  overrides: Partial<Config> = {},
  logger?: BuildOptions['logger'],
): Promise<FastifyInstance> {
  const app = await buildServer({
    config: testConfig({ modulesDir: await makeModules(specs), ...overrides }),
    token: TOKEN,
    logger,
  })
  apps.push(app)
  return app
}

// GET over a real socket with the path sent verbatim (inject may strip a fragment).
async function rawGet(app: FastifyInstance, path: string): Promise<{ status: number; body: string }> {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 })
  const { port } = app.server.address() as AddressInfo
  let req: http.ClientRequest | undefined
  try {
    return await within(
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        req = http.request(
          { host: '127.0.0.1', port, path, agent: false, headers: { authorization: `Bearer ${TOKEN}` } },
          (res) => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => {
              body += String(chunk)
            })
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body })
            })
          },
        )
        req.on('error', reject)
        req.end()
      }),
      2000,
      `no answer to GET ${path}`,
    )
  } finally {
    req?.destroy()
  }
}

function collector(): { lines: Record<string, unknown>[]; logger: BuildOptions['logger'] } {
  const lines: Record<string, unknown>[] = []
  return {
    lines,
    logger: {
      level: 'info',
      stream: {
        write: (line: string) => {
          lines.push(JSON.parse(line))
        },
      },
    },
  }
}

test('a module serves routes under its prefix and gets its settings', async () => {
  const app = await start(
    {
      hi: {
        code: `export default async (app, settings) => { app.get('/', { schema: { description: 'a test route' } }, async () => settings) }`,
      },
    },
    { modules: { hi: { enabled: true, settings: { greeting: 'yo' } } } },
  )
  assert.deepEqual((await get(app, '/api/hi/')).json(), { greeting: 'yo' })
  assert.deepEqual((await status(app)).hi, ['running', undefined])
})

test('index.js loads like index.ts', async () => {
  const app = await start(
    {
      hi: {
        file: 'index.js',
        code: `export default async (app, settings) => { app.get('/', { schema: { description: 'a test route' } }, async () => settings) }`,
      },
    },
    { modules: { hi: { enabled: true, settings: { greeting: 'yo' } } } },
  )
  assert.deepEqual((await get(app, '/api/hi/')).json(), { greeting: 'yo' })
  assert.deepEqual((await status(app)).hi, ['running', undefined])
})

test('typed TypeScript in a module runs', async () => {
  const app = await start({
    typed: {
      code: `interface Answer { n: number }
export default async (app: any) => { const n: number = 1; app.get('/', { schema: { description: 'a test route' } }, async (): Promise<Answer> => ({ n })) }`,
    },
  })
  assert.deepEqual((await get(app, '/api/typed/')).json(), { n: 1 })
  assert.deepEqual((await status(app)).typed, ['running', undefined])
})

test('a module sees exactly the modules it declared', async () => {
  const app = await start({
    a: { code: `export default async () => ({ hi: () => 'a' })` },
    b: { code: `export default async () => ({})` },
    c: {
      needs: { modules: ['a'] },
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => ({ keys: Object.keys(app.modules), hi: app.modules.a.hi(), inherited: 'constructor' in app.modules })) }`,
    },
  })
  assert.deepEqual((await get(app, '/api/c/')).json(), { keys: ['a'], hi: 'a', inherited: false })
})

test('modules start after their needs, whatever their folder names', async () => {
  const app = await start({
    'a-first': {
      name: 'zeta',
      needs: { modules: ['alpha'] },
      code: `export default async (app) => { const v = app.modules.alpha.v; app.get('/', { schema: { description: 'a test route' } }, async () => ({ v })) }`,
    },
    'z-last': { name: 'alpha', code: `export default async () => ({ v: 1 })` },
  })
  assert.deepEqual((await get(app, '/api/zeta/')).json(), { v: 1 })
  const s = await status(app)
  assert.deepEqual(s.zeta, ['running', undefined])
  assert.deepEqual(s.alpha, ['running', undefined])
})

test('hooks and decorators stay inside a module', async () => {
  const app = await start({
    a: {
      code: `export default async (app) => {
  app.addHook('onRequest', async (request, reply) => { reply.header('x-a', '1') })
  app.decorate('secret', 42)
  app.get('/', { schema: { description: 'a test route' } }, async () => 'a')
}`,
    },
    b: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => ({ secret: app.hasDecorator('secret') })) }`,
    },
  })
  const b = await get(app, '/api/b/')
  assert.deepEqual(b.json(), { secret: false })
  assert.equal(b.headers['x-a'], undefined)
  assert.equal((await get(app, '/api/a/')).headers['x-a'], '1')
})

test('a module named constructor works', async () => {
  const app = await start({
    constructor: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'built') }`,
    },
  })
  const r = await get(app, '/api/constructor/')
  assert.equal(r.statusCode, 200)
  assert.equal(r.body, 'built')
  assert.deepEqual((await status(app)).constructor, ['running', undefined])
})

test('each start failure is contained', async () => {
  const cases: Record<string, [ModuleSpec, RegExp]> = {
    'bad-import': [{ code: `throw new Error('top')` }, /^import failed: top/],
    'bad-syntax': [{ code: `export default async ( => {}` }, /^import failed: /],
    'no-function': [{ code: `export default 42` }, /^default export is not a function$/],
    throws: [
      {
        code: `export default async (app) => { app.get('/early', { schema: { description: 'a test route' } }, async () => 'x'); throw new Error('boom') }`,
      },
      /^start failed: boom$/,
    ],
    hangs: [{ code: `export default () => new Promise(() => {})` }, /^did not finish starting within 200 ms$/],
    'hangs-import': [{ code: `await new Promise(() => {})` }, /^did not finish starting within 200 ms$/],
    nested: [
      {
        code: `export default async (app) => { app.register(async () => { throw new Error('inner') }); return { x: 1 } }`,
      },
      /^start failed: inner$/,
    ],
    'returns-number': [
      { code: `export default async () => 7` },
      /^returned a number; a module returns an object or nothing$/,
    ],
    'returns-null': [
      { code: `export default async () => null` },
      /^returned null; a module returns an object or nothing$/,
    ],
    'returns-array': [
      { code: `export default async () => []` },
      /^returned an array; a module returns an object or nothing$/,
    ],
    'returns-function': [
      { code: `export default async () => () => 1` },
      /^returned a function; a module returns an object or nothing$/,
    ],
    callback: [
      {
        code: `export default (app, opts, done) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'cb'); done() }`,
      },
      /^default export must be an async function \(app, settings\); callback-style plugins are not supported$/,
    ],
    'needs-ghost': [{ needs: { modules: ['ghost'] } }, /^needs module "ghost", which is missing$/],
    'cycle-a': [{ needs: { modules: ['cycle-b'] } }, /^is in a cycle of needs, or needs a module that is$/],
    'cycle-b': [{ needs: { modules: ['cycle-a'] } }, /^is in a cycle of needs, or needs a module that is$/],
  }
  const specs = Object.fromEntries(Object.entries(cases).map(([k, [spec]]) => [k, spec]))
  specs.good = {
    code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'ok') }`,
  }
  specs.wants = {
    needs: { modules: ['nested'] },
    code: `globalThis.__argusImported.push('wants'); export default async () => {}`,
  }
  const app = await start(specs, { moduleTimeoutMs: 200 })
  const s = await status(app)
  for (const [name, [, reason]] of Object.entries(cases)) {
    assert.equal(s[name]?.[0], 'failed', name)
    assert.match(s[name][1] ?? '', reason, name)
  }
  assert.equal((await get(app, '/api/good/')).body, 'ok')
  assert.deepEqual(s.wants, ['failed', 'needs module "nested", which failed'])
  assert.deepEqual(globalThis.__argusImported, [])
})

test('a failing inner plugin beside a start failure is contained', async () => {
  const app = await start({
    both: {
      code: `export default async (app) => { app.register(async () => { throw new Error('inner') }); throw new Error('outer') }`,
    },
    good: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'ok') }`,
    },
  })
  assert.deepEqual((await status(app)).both, ['failed', 'start failed: outer'])
  assert.equal((await get(app, '/api/good/')).body, 'ok')
})

test('a failed module answers 503 on every path, exactly its prefix', async () => {
  const app = await start({
    notes: {
      code: `export default async (app) => { app.get('/early', { schema: { description: 'a test route' } }, async () => 'x'); throw new Error('boom') }`,
    },
    notesx: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'x') }`,
    },
  })
  for (const url of [
    '/api/notes',
    '/api/notes/',
    '/api/notes/early',
    '/api/notes/other',
    '/api/notes?x=1',
    '/api/%6Eotes/early',
  ]) {
    const r = await get(app, url)
    assert.equal(r.statusCode, 503, url)
    assert.deepEqual(r.json(), refusal(503, 'ARGUS_MODULE_FAILED', 'notes: start failed: boom'))
  }
  assert.equal((await get(app, '/api/notesx/')).body, 'x')
  assert.equal((await app.inject({ url: '/api/notes/early' })).statusCode, 401)
})

test('a broken folder does not shadow a running module of its folder name', async () => {
  const app = await start({
    notes: { rawPackageJson: '{ not json' },
    'notes-v2': {
      name: 'notes',
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'v2') }`,
    },
    broken: { rawPackageJson: '{ not json' },
  })
  const r = await get(app, '/api/notes/')
  assert.equal(r.statusCode, 200)
  assert.equal(r.body, 'v2')
  assert.equal((await get(app, '/api/broken/')).statusCode, 404)
})

test('a disabled module is not imported and answers 503 module_disabled', async () => {
  const app = await start(
    { off: { code: `globalThis.__argusImported.push('off'); export default async () => {}` } },
    { modules: { off: { enabled: false, settings: {} } } },
  )
  assert.deepEqual((await status(app)).off, ['disabled', undefined])
  const r = await get(app, '/api/off/x')
  assert.equal(r.statusCode, 503)
  assert.deepEqual(r.json(), refusal(503, 'ARGUS_MODULE_DISABLED', 'off: disabled in the config'))
  assert.deepEqual(globalThis.__argusImported, [])
})

test('invalid and duplicate modules are listed, with their folders', async () => {
  const app = await start({ one: { name: 'dup' }, two: { name: 'dup' }, bad: { argus: { name: 'Bad Name' } } })
  const modules: { name: string; folder: string; state: string; error?: string }[] = (
    await get(app, '/core/status')
  ).json().modules
  const dups = modules.filter((m) => m.name === 'dup')
  assert.deepEqual(
    dups.map((m) => [m.folder, m.state]),
    [
      ['one', 'failed'],
      ['two', 'failed'],
    ],
  )
  const bad = modules.find((m) => m.folder === 'bad')
  assert.equal(bad?.state, 'failed')
  assert.deepEqual(Object.keys(dups[0] ?? {}).toSorted(byText), [
    'error',
    'folder',
    'name',
    'needs',
    'state',
    'version',
  ])
})

test('onClose of a failed module still runs', async () => {
  const app = await start({
    closer: {
      code: `export default async (app) => { app.addHook('onClose', async () => { globalThis.__argusClosed.push('closer') }); throw new Error('boom') }`,
    },
  })
  assert.equal((await status(app)).closer?.[0], 'failed')
  await app.close()
  apps = []
  assert.deepEqual(globalThis.__argusClosed, ['closer'])
})

test('buildServer logs every module once at start; a late failure adds one error line', async () => {
  const { lines, logger } = collector()
  await start(
    {
      up: {},
      off: {},
      store: { needs: { stores: ['postgres'] } },
      throws: { code: `export default async () => { throw new Error('boom') }` },
      late: {
        code: `export default async (app) => { app.addHook('onReady', async () => { throw new Error('late') }) }`,
      },
    },
    { modules: { off: { enabled: false, settings: {} } } },
    logger,
  )
  const states = lines.filter((l) => l.module !== undefined && l.msg === `module ${String(l.state)}`)
  assert.deepEqual(
    states.map((l) => [l.module, l.state, l.level, l.error]),
    [
      ['off', 'disabled', 30, undefined],
      ['store', 'failed', 50, 'needs postgres, which is not enabled'],
      ['late', 'running', 30, undefined],
      ['throws', 'failed', 50, 'start failed: boom'],
      ['up', 'running', 30, undefined],
      ['late', 'failed', 50, 'start failed: late'],
    ],
  )
  // No other line names a module outside a request.
  assert.equal(lines.filter((l) => l.module !== undefined && l.reqId === undefined).length, states.length)
})

test('request log lines carry the module name', async () => {
  const { lines, logger } = collector()
  const app = await start(
    {
      hi: {
        code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'hi') }`,
      },
    },
    {},
    logger,
  )
  await get(app, '/api/hi/')
  assert.ok(lines.some((l) => l.module === 'hi' && l.reqId !== undefined))
})

test('a config entry for a module that is not in the folder is logged as a warning', async () => {
  const { lines, logger } = collector()
  await start({}, { modules: { ghost: { enabled: true, settings: {} } } }, logger)
  assert.ok(
    lines.some((l) => l.level === 40 && l.module === 'ghost' && String(l.msg).includes('not in the modules folder')),
  )
})

test('a failed module answers 503 for a raw # in the URL', async () => {
  const app = await start({
    notes: {
      code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'root'); app.get('/early', { schema: { description: 'a test route' } }, async () => 'x'); throw new Error('boom') }`,
    },
  })
  for (const path of ['/api/notes#x', '/api/notes#/early', '/api/notes/early#x', '/api/notes']) {
    const r = await rawGet(app, path)
    assert.equal(r.status, 503, path)
    assert.deepEqual(JSON.parse(r.body), refusal(503, 'ARGUS_MODULE_FAILED', 'notes: start failed: boom'), path)
  }
})

test('an inner plugin that never finishes fails its module, not the server', async () => {
  const app = await start(
    {
      'hang-async': { code: `export default async (app) => { app.register(() => new Promise(() => {})) }` },
      'hang-callback': { code: `export default async (app) => { app.register((instance, opts, done) => {}) }` },
      later: { needs: { modules: ['hang-async'] }, code: `export default async () => {}` },
      zz: {
        code: `export default async (app) => { app.get('/', { schema: { description: 'a test route' } }, async () => 'zz') }`,
      },
    },
    { moduleTimeoutMs: 200 },
  )
  const s = await status(app)
  assert.deepEqual(s['hang-async'], ['failed', 'did not finish starting within 200 ms'])
  assert.deepEqual(s['hang-callback'], ['failed', 'did not finish starting within 200 ms'])
  assert.deepEqual(s.later, ['failed', 'needs module "hang-async", which failed'])
  assert.deepEqual(s.zz, ['running', undefined])
  assert.equal((await get(app, '/api/zz/')).body, 'zz')
})

test('a throwing onReady hook fails its module, not the server', async () => {
  const app = await start(
    {
      'ready-sync': {
        code: `export default async (app) => { app.addHook('onReady', function () { throw new Error('sync ready') }); app.get('/', { schema: { description: 'a test route' } }, async () => 'x') }`,
      },
      'ready-async': {
        code: `export default async (app) => { app.addHook('onReady', async () => { throw new Error('async ready') }); app.get('/', { schema: { description: 'a test route' } }, async () => 'x') }`,
      },
      'ready-hangs': { code: `export default async (app) => { app.addHook('onReady', () => new Promise(() => {})) }` },
      good: {
        code: `export default async (app) => { app.addHook('onReady', async () => {}); app.get('/', { schema: { description: 'a test route' } }, async () => 'ok') }`,
      },
    },
    { moduleTimeoutMs: 200 },
  )
  const s = await status(app)
  assert.deepEqual(s['ready-sync'], ['failed', 'start failed: sync ready'])
  assert.deepEqual(s['ready-async'], ['failed', 'start failed: async ready'])
  assert.deepEqual(s['ready-hangs'], ['failed', 'did not finish starting within 200 ms'])
  assert.deepEqual(s.good, ['running', undefined])
  assert.equal((await get(app, '/api/ready-sync/')).statusCode, 503)
  assert.equal((await get(app, '/api/good/')).body, 'ok')
})

test('a callback-style onReady hook works, and one that fails stops the start', async () => {
  const works = await start({
    m: {
      code: `export default async (app) => { app.addHook('onReady', (done) => done()); app.get('/', { schema: { description: 'a test route' } }, async () => 'ok') }`,
    },
  })
  assert.deepEqual((await status(works)).m, ['running', undefined])
  const config = testConfig({
    modulesDir: await makeModules({
      m: {
        code: `export default async (app) => { app.addHook('onReady', (done) => done(new Error('callback ready'))) }`,
      },
    }),
  })
  await assert.rejects(buildServer({ config, token: TOKEN }), /callback ready/)
})

test('a module that set its own not-found handler and then failed answers 503 on every path', async () => {
  const app = await start({
    m: {
      code: `export default async (app) => {
        app.setNotFoundHandler((request, reply) => reply.code(404).send({ mine: true }))
        app.get('/', { schema: { description: 'a test route' } }, async () => 'x')
        throw new Error('boom')
      }`,
    },
  })
  for (const url of ['/api/m/', '/api/m/nothing/here']) {
    const r = await get(app, url)
    assert.deepEqual([r.statusCode, r.json()], [503, refusal(503, 'ARGUS_MODULE_FAILED', 'm: start failed: boom')], url)
  }
})

test('a module logs with its name', async () => {
  const { lines, logger } = collector()
  const app = await start(
    {
      hi: {
        code: `export default async (app) => { app.log.info('starting hi'); app.get('/', { schema: { description: 'a test route' } }, async () => 'hi') }`,
      },
    },
    {},
    logger,
  )
  assert.ok(lines.some((l) => l.msg === 'starting hi' && l.module === 'hi'))
  await get(app, '/api/hi/')
  assert.ok(lines.some((l) => l.module === 'hi' && l.reqId !== undefined))
})

test("an invalid route schema in a module stops the start with Fastify's error, which names the route", async () => {
  const schemas = {
    validation: `{ description: 'a test route', body: { type: 'nope' } }`,
    serialization: `{ description: 'a test route', response: { 200: { type: 'nope' } } }`,
  }
  for (const [kind, schema] of Object.entries(schemas)) {
    const config = testConfig({
      modulesDir: await makeModules({
        m: { code: `export default async (app) => { app.post('/', { schema: ${schema} }, async () => 'x') }` },
      }),
    })
    await assert.rejects(buildServer({ config, token: TOKEN }), (err: Error & { code?: string }) => {
      assert.match(String(err.code), /^FST_ERR_SCH_(VALIDATION|SERIALIZATION)_BUILD$/, kind)
      assert.match(err.message, /^Failed building the \w+ schema for POST: \/api\/m, /, kind)
      return true
    })
  }
})

test('an invalid route schema in a disabled module does not stop the start', async () => {
  await start(
    {
      m: {
        code: `export default async (app) => { app.post('/', { schema: { description: 'a test route', body: { type: 'nope' } } }, async () => 'x') }`,
      },
    },
    { modules: { m: { enabled: false, settings: {} } } },
  )
})

test('buildServer closes what it opened when it throws', async () => {
  const config = testConfig({
    modulesDir: await makeModules({
      m: {
        code: `export default async (app) => { app.addHook('onClose', async () => { globalThis.__argusClosed.push('m') }); app.post('/', { schema: { description: 'a test route', body: { type: 'nope' } } }, async () => 'x') }`,
      },
    }),
  })
  await assert.rejects(buildServer({ config, token: TOKEN }), { code: 'FST_ERR_SCH_VALIDATION_BUILD' })
  assert.deepEqual(globalThis.__argusClosed, ['m'])
})
