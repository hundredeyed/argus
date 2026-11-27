import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Found } from '../src/manifest.ts'
import { resolveModules } from '../src/resolve.ts'

function f(name: string, needs: { modules?: string[]; stores?: string[] } = {}, extra: Partial<Found> = {}): Found {
  const folder = extra.folder ?? name
  return {
    folder,
    dir: `/srv/modules/${folder}`,
    name,
    version: '0.1.0',
    description: `the ${name} module`,
    core: '*',
    updated: null,
    author: null,
    repository: null,
    doc: '',
    needs: { modules: needs.modules ?? [], stores: needs.stores ?? [] },
    moduleRanges: Object.fromEntries((needs.modules ?? []).map((m) => [m, '*'])),
    warnings: [],
    entry: `/srv/modules/${folder}/index.ts`,
    error: null,
    claimed: true,
    ...extra,
  }
}

const run = (found: Found[], stores: string[] = [], disabled: string[] = []) =>
  resolveModules(found, { enabledStores: new Set(stores), disabled: new Set(disabled) })
const state = (r: ReturnType<typeof run>, name: string) => {
  const m = r.records.find((x) => x.name === name)
  assert.ok(m, `no record named ${name}`)
  return [m.state, m.error]
}

test('order: needs first, then by name', () => {
  assert.deepEqual(run([f('zeta'), f('alpha', { modules: ['zeta'] }), f('beta')]).order, ['beta', 'zeta', 'alpha'])
})

test('records: every module, sorted by name then folder, with its fields', () => {
  const r = run([f('b'), f('a', {}, { folder: 'z' }), f('a', {}, { folder: 'y' })])
  assert.deepEqual(
    r.records.map((m) => [m.name, m.folder]),
    [
      ['a', 'y'],
      ['a', 'z'],
      ['b', 'b'],
    ],
  )
  const b = r.records[2]
  assert.deepEqual(
    { ...b },
    {
      name: 'b',
      folder: 'b',
      dir: '/srv/modules/b',
      version: '0.1.0',
      description: 'the b module',
      core: '*',
      updated: null,
      author: null,
      repository: null,
      doc: '',
      moduleRanges: {},
      warnings: [],
      settings: null,
      endpoints: [],
      loaded: false,
      needs: { modules: [], stores: [] },
      entry: '/srv/modules/b/index.ts',
      claimed: true,
      state: 'pending',
    },
  )
})

test('an unclaimed folder name does not clash with a module that claims it', () => {
  const r = run([
    f('notes', {}, { error: 'package.json is not valid JSON', claimed: false }),
    f('notes', {}, { folder: 'notes-v2' }),
  ])
  const byFolder = (folder: string) => r.records.find((m) => m.folder === folder)
  assert.deepEqual(
    [byFolder('notes-v2')?.state, byFolder('notes-v2')?.error, byFolder('notes-v2')?.claimed],
    ['pending', undefined, true],
  )
  assert.deepEqual(
    [byFolder('notes')?.state, byFolder('notes')?.error, byFolder('notes')?.claimed],
    ['failed', 'package.json is not valid JSON', false],
  )
  assert.deepEqual(r.order, ['notes'])
})

test('a name only an unclaimed entry has is missing', () => {
  const r = run([
    f('x', {}, { error: '"argus.name" must match pattern "^[a-z][a-z0-9-]*$"', claimed: false }),
    f('user', { modules: ['x'] }),
  ])
  assert.deepEqual(state(r, 'user'), ['failed', 'needs module "x", which is missing'])
})

test('a claimed name with an invalid manifest still claims it', () => {
  const r = run([
    f('x', {}, { error: 'no index.ts or index.js' }),
    f('x', {}, { folder: 'x2' }),
    f('user', { modules: ['y'] }),
    f('y', {}, { error: 'no index.ts or index.js' }),
  ])
  for (const m of r.records.filter((record) => record.name === 'x')) assert.equal(m.state, 'failed')
  assert.equal(r.records.find((m) => m.folder === 'x2')?.error, 'duplicate module name "x" (folders x, x2)')
  assert.deepEqual(state(r, 'user'), ['failed', 'needs module "y", which failed'])
})

test('a store that is not enabled', () => {
  const r = run([f('notes', { stores: ['postgres'] })], ['redis'])
  assert.deepEqual(state(r, 'notes'), ['failed', 'needs postgres, which is not enabled'])
  assert.deepEqual(r.order, [])
  assert.deepEqual(run([f('notes', { stores: ['postgres'] })], ['postgres']).order, ['notes'])
})

test('a needed module that is missing, disabled or failed, and the cascade', () => {
  const r = run(
    [f('a', { modules: ['ghost'] }), f('b', { modules: ['off'] }), f('off'), f('c', { modules: ['a'] })],
    [],
    ['off'],
  )
  assert.deepEqual(state(r, 'a'), ['failed', 'needs module "ghost", which is missing'])
  assert.deepEqual(state(r, 'b'), ['failed', 'needs module "off", which is disabled'])
  assert.deepEqual(state(r, 'off'), ['disabled', undefined])
  assert.deepEqual(state(r, 'c'), ['failed', 'needs module "a", which failed'])
})

test('an invalid manifest fails with its reason, even when disabled', () => {
  const r = run([f('m', {}, { error: 'no index.ts or index.js' })], [], ['m'])
  assert.deepEqual(state(r, 'm'), ['failed', 'no index.ts or index.js'])
  assert.deepEqual(r.order, [])
})

test('two modules with one name both fail', () => {
  const r = run([f('dup', {}, { folder: 'one' }), f('dup', {}, { folder: 'two' }), f('user', { modules: ['dup'] })])
  assert.equal(r.records.filter((m) => m.name === 'dup').length, 2)
  for (const m of r.records.filter((record) => record.name === 'dup'))
    assert.deepEqual([m.state, m.error], ['failed', 'duplicate module name "dup" (folders one, two)'])
  assert.deepEqual(state(r, 'user'), ['failed', 'needs module "dup", which failed'])
})

test('a cycle fails all its members, and those that need them', () => {
  const r = run([
    f('a', { modules: ['b'] }),
    f('b', { modules: ['a'] }),
    f('c', { modules: ['a'] }),
    f('self', { modules: ['self'] }),
    f('ok'),
  ])
  for (const name of ['a', 'b', 'c', 'self'])
    assert.deepEqual(state(r, name), ['failed', 'is in a cycle of needs, or needs a module that is'], name)
  assert.deepEqual(r.order, ['ok'])
})

test('module names that are built-in object keys are plain names', () => {
  const r = run([f('constructor', { modules: ['to-string'] }), f('to-string')])
  assert.deepEqual(r.order, ['to-string', 'constructor'])
  assert.deepEqual(state(run([f('a', { modules: ['constructor'] })]), 'a'), [
    'failed',
    'needs module "constructor", which is missing',
  ])
})
