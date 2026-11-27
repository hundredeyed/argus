// The module contract (docs/module-contract.md): version ranges, the settings schema, warnings, and what
// GET /core/skill/<module> says about a module.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CORE_VERSION } from '../src/resolve.ts'
import { buildServer } from '../src/server.ts'
import { TOKEN, get, makeModules, status, testConfig } from './helpers.ts'
import type { ModuleSpec } from './helpers.ts'

async function started(specs: Record<string, ModuleSpec>, modules: Record<string, unknown> = {}) {
  const modulesDir = await makeModules(specs)
  return buildServer({ config: testConfig({ modulesDir, modules: modules as never }), token: TOKEN })
}

test('a module whose argus.core does not take in this core fails; one that does runs', async () => {
  const app = await started({ old: { core: '^0.0.1' }, now: { core: `^${CORE_VERSION}` }, any: { core: '*' } })
  try {
    assert.deepEqual(
      { ...(await status(app)) },
      {
        any: ['running', undefined],
        now: ['running', undefined],
        old: ['failed', `needs argus ^0.0.1, and this core is ${CORE_VERSION}`],
      },
    )
  } finally {
    await app.close()
  }
})

test('a needed module outside the range it is needed in fails the module that needs it', async () => {
  const app = await started({
    base: { version: '1.4.0' },
    fits: { needs: { modules: { base: '^1.2.0' } } },
    newer: { needs: { modules: { base: '^2.0.0' } } },
    after: { needs: { modules: { newer: '*' } } },
  })
  try {
    assert.deepEqual(
      { ...(await status(app)) },
      {
        after: ['failed', 'needs module "newer", which failed'],
        base: ['running', undefined],
        fits: ['running', undefined],
        newer: ['failed', 'needs module "base" ^2.0.0, which is 1.4.0'],
      },
    )
  } finally {
    await app.close()
  }
})

const GREETER = `
import { Type } from '@fastify/type-provider-typebox'
export const settings = Type.Object(
  { greeting: Type.String({ default: 'hello', maxLength: 10 }), times: Type.Integer({ minimum: 1, default: 1 }) },
  { additionalProperties: false },
)
export default async (app, s) => {
  app.get('/', { schema: { description: 'what the settings came to' } }, async () => s)
}
`

test('settings are checked against the exported schema, with its defaults filled in', async () => {
  const app = await started(
    { a: { code: GREETER }, b: { code: GREETER }, c: { code: GREETER }, d: { code: GREETER } },
    {
      a: { enabled: true, settings: {} },
      b: { enabled: true, settings: { greeting: 'hi', times: 3 } },
      c: { enabled: true, settings: { greeting: 5 } },
      d: { enabled: true, settings: { greting: 'hi' } },
    },
  )
  try {
    assert.deepEqual((await get(app, '/api/a/')).json(), { greeting: 'hello', times: 1 })
    assert.deepEqual((await get(app, '/api/b/')).json(), { greeting: 'hi', times: 3 })
    const s = await status(app)
    assert.deepEqual(s.c, ['failed', 'invalid settings: "greeting" must be string'])
    assert.deepEqual(s.d, ['failed', 'invalid settings: unknown key "greting"'])
  } finally {
    await app.close()
  }
})

test('a settings export that is not a schema fails the module; no export passes the settings as they are', async () => {
  const app = await started(
    {
      notschema: { code: `export const settings = 'x'\nexport default async () => {}` },
      badschema: { code: `export const settings = { type: 'nope' }\nexport default async () => {}` },
      plain: {
        code: `export default async (app, s) => { app.get('/', { schema: { description: 'the settings' } }, async () => s) }`,
      },
    },
    { plain: { enabled: true, settings: { anything: [1] } } },
  )
  try {
    const s = await status(app)
    assert.deepEqual(s.notschema, [
      'failed',
      'export "settings" must be a schema of the settings (TypeBox, or JSON Schema)',
    ])
    assert.match(s.badschema?.[1] ?? '', /^the settings schema is invalid: /)
    assert.deepEqual((await get(app, '/api/plain/')).json(), { anything: [1] })
  } finally {
    await app.close()
  }
})

test('warnings are logged, and listed by /core/status and /core/skill/<module>', async () => {
  const app = await started({ nodoc: { doc: null }, doc: {} })
  try {
    const modules = (await get(app, '/core/status')).json().modules as { name: string; warnings?: string[] }[]
    assert.deepEqual(
      modules.map((m) => [m.name, m.warnings]),
      [
        ['doc', undefined],
        ['nodoc', ['MODULE.md is missing: write it with the argus-module-docs skill']],
      ],
    )
    assert.equal((await get(app, '/core/status')).json().modules[1].state, 'running')
    assert.deepEqual((await get(app, '/core/skill/nodoc')).json().warnings, [
      'MODULE.md is missing: write it with the argus-module-docs skill',
    ])
  } finally {
    await app.close()
  }
})

test('/core/skill/<module> carries the contract: versions, updated, author, repository, MODULE.md and settings', async () => {
  const modulesDir = await makeModules({
    base: { version: '1.0.0' },
    full: {
      argus: { name: 'full', core: '*', updated: '2026-11-01', needs: { modules: { base: '^1.0.0' } } },
      doc: '## Purpose\n\nTo show every field.\n',
      code: GREETER,
    },
  })
  const fs = await import('node:fs')
  const path = await import('node:path')
  const pkgFile = path.join(modulesDir, 'full', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  pkg.author = { name: 'Ada', email: 'ada@example.com' }
  pkg.repository = 'https://example.com/full.git'
  fs.writeFileSync(pkgFile, JSON.stringify(pkg))
  const app = await buildServer({ config: testConfig({ modulesDir }), token: TOKEN })
  try {
    const skill = (await get(app, '/core/skill/full')).json()
    assert.deepEqual(
      [skill.argusCore, skill.core, skill.moduleVersions, skill.updated, skill.author, skill.repository, skill.doc],
      [
        '*',
        CORE_VERSION,
        { base: '^1.0.0' },
        '2026-11-01',
        { name: 'Ada', email: 'ada@example.com' },
        'https://example.com/full.git',
        '## Purpose\n\nTo show every field.\n',
      ],
    )
    assert.deepEqual(Object.keys(skill.settings.properties), ['greeting', 'times'])
    assert.equal(skill.settings.properties.greeting.default, 'hello')
    // What a module does not give is left out, not sent empty.
    const base = (await get(app, '/core/skill/base')).json()
    assert.deepEqual(
      ['updated', 'author', 'repository', 'settings'].filter((key) => key in base),
      [],
    )
    assert.equal(base.doc, '')
  } finally {
    await app.close()
  }
})
