import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { StartError } from '../src/errors.ts'
import { findModules } from '../src/manifest.ts'
import { makeModules } from './helpers.ts'
import type { ModuleSpec } from './helpers.ts'

test('reads name, version, needs and entry', async () => {
  const dir = await makeModules({
    'folder-a': { name: 'alpha', version: '1.2.3', needs: { modules: ['b'], stores: ['postgres'] } },
    b: { file: 'index.js' },
  })
  const found = await findModules(dir, () => {})
  assert.deepEqual(
    found.map((m) => m.folder),
    ['b', 'folder-a'],
  ) // sorted by folder
  const [b, a] = found
  assert.ok(a !== undefined && b !== undefined)
  assert.deepEqual(
    { folder: a.folder, name: a.name, version: a.version, needs: a.needs, error: a.error },
    {
      folder: 'folder-a',
      name: 'alpha',
      version: '1.2.3',
      needs: { modules: ['b'], stores: ['postgres'] },
      error: null,
    },
  )
  assert.equal(a.dir, path.join(dir, 'folder-a'))
  assert.equal(a.entry, path.join(dir, 'folder-a/index.ts'))
  assert.equal(b.entry, path.join(dir, 'b/index.js'))
  assert.deepEqual(b.needs, { modules: [], stores: [] })
})

test('index.ts wins over index.js', async () => {
  const dir = await makeModules({ both: {} })
  fs.writeFileSync(path.join(dir, 'both/index.js'), 'export default async () => {}')
  const [m] = await findModules(dir, () => {})
  assert.ok(m !== undefined)
  assert.equal(m.entry, path.join(dir, 'both/index.ts'))
  assert.equal(m.error, null)
})

test('invalid manifests carry a reason and keep the folder name', async () => {
  const cases: [ModuleSpec, RegExp][] = [
    [{ rawPackageJson: '{' }, /package\.json is not valid JSON/],
    [{ argus: { name: 'Bad_Name', core: '*' } }, /^"argus\.name" must match pattern "\^\[a-z\]\[a-z0-9-\]\*\$"$/],
    [{ argus: { core: '*' } }, /^"argus" must have required property 'name'$/],
    [{ name: 'all' }, /^argus\.name "all" is reserved \(argus skill all means every module\): choose another$/],
    [{ argus: { name: 'x' } }, /^"argus" must have required property 'core'$/],
    [{ argus: 'x' }, /^"argus" must be object$/],
    [{ core: 'soon' }, /^argus\.core "soon" is not a version range$/],
    [{ argus: { name: 'x', core: '*', needs: { modules: 'a' } } }, /^"argus\.needs\.modules" must be object$/],
    [
      { argus: { name: 'x', core: '*', needs: { modules: ['a'] } } },
      /^argus\.needs\.modules must name each module with the versions it works with, such as \{ "hello": "\^0\.2\.0" \}$/,
    ],
    [
      { argus: { name: 'x', core: '*', needs: { modules: { Bad: '*' } } } },
      /^unknown key "argus\.needs\.modules\.Bad"$/,
    ],
    [{ needs: { modules: { a: 'newest' } } }, /^argus\.needs\.modules\.a "newest" is not a version range$/],
    [
      { argus: { name: 'x', core: '*', needs: { stores: ['mysql'] } } },
      /^"argus\.needs\.stores\.0" must be equal to one of the allowed values$/,
    ],
    [{ argus: { name: 'x', core: '*', updated: '24.11.2026' } }, /^"argus\.updated" must match pattern/],
    [{ argus: { name: 'x', core: '*', updated: '2026-02-30' } }, /^argus\.updated "2026-02-30" is not a date$/],
    [{ argus: { name: 'x', core: '*', updated: '2999-01-01' } }, /^argus\.updated "2999-01-01" is in the future$/],
    [{ version: 'one' }, /^package\.json "version" must be a semver version, such as 0\.1\.0$/],
    [{ description: '' }, /^package\.json has no "description": say what the module does$/],
    [{ description: 'x'.repeat(201) }, /^package\.json "description" is longer than 200 characters: /],
    [{ file: null }, /no index\.ts or index\.js/],
  ]
  for (const [spec, reason] of cases) {
    const [f] = await findModules(await makeModules({ m: spec }), () => {})
    assert.ok(f !== undefined)
    assert.match(f.error ?? '', reason)
    assert.equal(f.folder, 'm')
  }
})

test('an invalid manifest keeps a valid argus.name, and falls back to the folder name otherwise', async () => {
  const dir = await makeModules({
    one: { name: 'named', file: null },
    two: { argus: { name: 'Bad_Name', core: '*' } },
    three: { rawPackageJson: '{' },
  })
  const found = await findModules(dir, () => {})
  assert.deepEqual(
    found.map((f) => [f.folder, f.name, f.version]),
    [
      ['one', 'named', '0.1.0'],
      ['three', 'three', ''],
      ['two', 'two', '0.1.0'],
    ],
  )
  assert.ok(found.every((f) => f.error !== null))
})

test('claimed: true only when argus.name is present and valid', async () => {
  const dir = await makeModules({
    good: {},
    'no-entry': { name: 'named', file: null },
    'bad-store': { argus: { name: 'stored', core: '*', needs: { stores: ['mysql'] } } },
    'bad-json': { rawPackageJson: '{' },
    'bad-name': { argus: { name: 'Bad_Name', core: '*' } },
    'no-name': { argus: {} },
  })
  const found = await findModules(dir, () => {})
  assert.deepEqual(Object.fromEntries(found.map((f) => [f.folder, f.claimed])), {
    good: true,
    'no-entry': true,
    'bad-store': true,
    'bad-json': false,
    'bad-name': false,
    'no-name': false,
  })
})

test('what is not a module is skipped', async () => {
  const dir = await makeModules({ real: {}, 'no-argus': { rawPackageJson: '{"name":"plain"}' } })
  fs.mkdirSync(path.join(dir, 'no-package'))
  fs.writeFileSync(path.join(dir, 'stray.txt'), 'hello')
  fs.mkdirSync(path.join(dir, '.git'))
  fs.mkdirSync(path.join(dir, 'node_modules'))
  const warnings: [Record<string, string>, string][] = []
  const found = await findModules(dir, (fields, message) => warnings.push([fields, message]))
  assert.deepEqual(
    found.map((f) => f.folder),
    ['real'],
  )
  assert.deepEqual(warnings, [
    [{ folder: 'no-argus' }, 'skipping a folder under the modules folder: its package.json has no "argus" field'],
    [{ folder: 'no-package' }, 'skipping a folder under the modules folder: it has no package.json'],
  ])
})

test('a modules folder that does not exist is no modules, with one warning naming it', async () => {
  const dir = path.join(os.tmpdir(), `argus-nope-${Date.now()}`)
  const warnings: [Record<string, string>, string][] = []
  assert.deepEqual(await findModules(dir, (fields, message) => warnings.push([fields, message])), [])
  assert.deepEqual(warnings, [[{ modulesDir: dir }, 'the modules folder does not exist']])
})

test('a modulesDir that is a file is refused with a StartError', async () => {
  const file = path.join(await makeModules({}), 'file')
  fs.writeFileSync(file, 'x')
  await assert.rejects(
    findModules(file, () => {}),
    (e) => e instanceof StartError && e.message === `modulesDir ${file} is not a folder`,
  )
})

test('the contract fields are read: core, updated, versions of needs, author, repository, MODULE.md', async () => {
  const dir = await makeModules({
    full: {
      argus: {
        name: 'full',
        core: '^0.2.0',
        updated: '2026-11-01',
        needs: { modules: { a: '^1.0.0' }, stores: ['redis'] },
      },
      doc: '## Purpose\n\nTo test.\n',
    },
  })
  const pkgFile = path.join(dir, 'full', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  pkg.author = 'Ada Lovelace <ada@example.com> (https://ada.example)'
  pkg.repository = { type: 'git', url: 'https://example.com/full.git' }
  fs.writeFileSync(pkgFile, JSON.stringify(pkg))
  const [f] = await findModules(dir, () => {})
  assert.ok(f !== undefined)
  assert.equal(f.error, null)
  assert.deepEqual(
    [f.core, f.updated, f.needs, { ...f.moduleRanges }, f.author, f.repository, f.doc, f.warnings],
    [
      '^0.2.0',
      '2026-11-01',
      { modules: ['a'], stores: ['redis'] },
      { a: '^1.0.0' },
      { name: 'Ada Lovelace', email: 'ada@example.com' },
      'https://example.com/full.git',
      '## Purpose\n\nTo test.\n',
      [],
    ],
  )
})

test('what is wrong but optional is a warning: no MODULE.md, an author email that is not one, no repository URL', async () => {
  const dir = await makeModules({ w: { doc: null } })
  const pkgFile = path.join(dir, 'w', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  pkg.author = { name: 'Ada', email: 'not mail' }
  pkg.repository = { type: 'git' }
  fs.writeFileSync(pkgFile, JSON.stringify(pkg))
  const [f] = await findModules(dir, () => {})
  assert.ok(f !== undefined)
  assert.equal(f.error, null)
  assert.deepEqual(f.author, { name: 'Ada' })
  assert.deepEqual(f.warnings, [
    'package.json "author" email "not mail" is not an email address',
    'package.json "repository" has no URL',
    'MODULE.md is missing: write it with the argus-module-docs skill',
  ])
})
