// The files module against a fake herdr-core (test/fake-hc.ts), whose machine.exec and file.read run here for real:
// a folder's entries, git's changes with their line counts, a diff, a read, and the refusals.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { parseListing, parseNumstat, parseStatus } from '../modules/files/index.ts'
import { buildServer } from '../src/server.ts'
import { fakeHc } from './fake-hc.ts'
import type { FakeHc } from './fake-hc.ts'
import { TOKEN, auth, testConfig } from './helpers.ts'

const TMP = path.join(import.meta.dirname, '.tmp')

const apps = new Set<FastifyInstance>()
const fakes = new Set<FakeHc>()
afterEach(async () => {
  for (const app of apps) await app.close()
  apps.clear()
  for (const fake of fakes) await fake.close()
  fakes.clear()
})

async function start(): Promise<FastifyInstance> {
  fs.mkdirSync(TMP, { recursive: true })
  const fake = await fakeHc(path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock'))
  fakes.add(fake)
  const app = await buildServer({
    config: testConfig({
      modulesDir: path.join(import.meta.dirname, '..', 'modules'),
      modules: {
        hello: { enabled: false, settings: {} },
        notes: { enabled: false, settings: {} },
        terminals: { enabled: true, settings: { socket: fake.socket, reconnectMs: 100 } },
        files: { enabled: true, settings: {} },
      },
    }),
    token: TOKEN,
  })
  apps.add(app)
  return app
}

const post = (app: FastifyInstance, route: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/files/${route}`, headers: auth, payload })

// A repository with one commit, then a change, a new file, a deletion and a rename.
function repository(): string {
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'repo-')))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'one\ntwo\nthree\n')
  fs.writeFileSync(path.join(dir, 'old.md'), 'old\n')
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'gone\n')
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'one\nTWO\nthree\nfour\n')
  fs.writeFileSync(path.join(dir, 'новый.md'), 'привет\n')
  fs.rmSync(path.join(dir, 'gone.txt'))
  git('mv', 'old.md', 'renamed.md')
  return dir
}

test('the parsers: ls -1Ap, porcelain status with a rename, numstat with a rename', () => {
  assert.deepEqual(parseListing('b.txt\n.git/\nsrc/\na.txt\n.env\n'), [
    { name: 'src', type: 'dir' },
    { name: '.env', type: 'file' },
    { name: 'a.txt', type: 'file' },
    { name: 'b.txt', type: 'file' },
  ])
  assert.deepEqual(parseStatus(' M src/a.ts\0R  new.md\0old.md\0?? x\0UU c\0'), [
    { path: 'src/a.ts', status: 'M' },
    { path: 'new.md', status: 'R', from: 'old.md' },
    { path: 'x', status: '?' },
    { path: 'c', status: 'U' },
  ])
  const counts = parseNumstat('2\t1\tsrc/a.ts\0-\t-\timg.png\x000\t0\t\0old.md\0new.md\0')
  assert.deepEqual(counts.get('src/a.ts'), { added: 2, removed: 1 })
  assert.deepEqual(counts.get('img.png'), {})
  assert.deepEqual(counts.get('new.md'), { added: 0, removed: 0 })
})

test('a folder, its changes with line counts, a diff of a change and of a new file, a read', async () => {
  const app = await start()
  const dir = repository()

  const list = await post(app, 'files.list', { path: dir })
  assert.equal(list.statusCode, 200)
  assert.deepEqual(
    list.json().entries.map((e: { name: string; type: string }) => `${e.type}:${e.name}`),
    ['dir:src', 'file:renamed.md', 'file:новый.md'],
  )

  const status = await post(app, 'files.status', { path: dir })
  assert.equal(status.statusCode, 200)
  const body = status.json()
  assert.equal(body.root, dir)
  assert.equal(body.branch, 'main')
  const byPath = new Map(body.changes.map((c: { path: string }) => [c.path.slice(dir.length + 1), c]))
  assert.deepEqual(byPath.get('src/auth.ts'), { path: `${dir}/src/auth.ts`, status: 'M', added: 2, removed: 1 })
  assert.deepEqual(byPath.get('gone.txt'), { path: `${dir}/gone.txt`, status: 'D', added: 0, removed: 1 })
  assert.deepEqual(byPath.get('renamed.md'), {
    path: `${dir}/renamed.md`,
    status: 'R',
    from: `${dir}/old.md`,
    added: 0,
    removed: 0,
  })
  assert.deepEqual(byPath.get('новый.md'), { path: `${dir}/новый.md`, status: '?' })

  // Only the folder's own subtree.
  const sub = (await post(app, 'files.status', { path: `${dir}/src` })).json()
  assert.deepEqual(
    sub.changes.map((c: { path: string }) => c.path),
    [`${dir}/src/auth.ts`],
  )

  const diff = (await post(app, 'files.diff', { path: `${dir}/src/auth.ts` })).json()
  assert.match(diff.diff, /^-two$/m)
  assert.match(diff.diff, /^\+TWO$/m)
  assert.equal(diff.truncated, false)
  const added = (await post(app, 'files.diff', { path: `${dir}/новый.md` })).json()
  assert.match(added.diff, /^\+привет$/m)

  const read = (await post(app, 'files.read', { path: `${dir}/src/auth.ts` })).json()
  assert.deepEqual(read, { path: `${dir}/src/auth.ts`, text: 'one\nTWO\nthree\nfour\n', lines: 4, truncated: false })
})

test('outside a repository, a missing folder, an unknown machine, a relative path', async () => {
  const app = await start()
  fs.mkdirSync(TMP, { recursive: true })
  // Outside this repository, whose test/.tmp is inside it.
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-files-')))
  const outside = (await post(app, 'files.status', { path: plain })).json()
  assert.deepEqual(outside, { path: plain, root: null, branch: null, changes: [] })

  const missing = await post(app, 'files.list', { path: `${plain}/nope` })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().code, 'FILES_NOT_FOUND')

  const machine = await post(app, 'files.list', { path: plain, on: 'box' })
  assert.equal(machine.statusCode, 404)
  assert.equal(machine.json().code, 'FILES_MACHINE_UNKNOWN')

  const relative = await post(app, 'files.list', { path: 'src' })
  assert.equal(relative.statusCode, 400)
  fs.rmSync(plain, { recursive: true, force: true })
})

test('a picture file comes with its type, told by its bytes; what is no picture, or too large, is refused', async () => {
  const app = await start()
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'pictures-')))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
  // Named as a text file: the bytes say what it is.
  fs.writeFileSync(path.join(dir, 'снимок экрана.txt'), Buffer.from(png, 'base64'))
  fs.writeFileSync(path.join(dir, 'notes.png'), 'just words\n')
  fs.writeFileSync(path.join(dir, 'huge.png'), Buffer.alloc(8_000_001))

  const picture = await post(app, 'files.image', { path: path.join(dir, 'снимок экрана.txt') })
  assert.equal(picture.statusCode, 200)
  assert.deepEqual(picture.json(), {
    path: path.join(dir, 'снимок экрана.txt'),
    mimeType: 'image/png',
    bytes: 70,
    data: png,
  })

  const words = await post(app, 'files.image', { path: path.join(dir, 'notes.png') })
  assert.equal(words.statusCode, 415)
  assert.equal(words.json().code, 'FILES_NOT_AN_IMAGE')
  const huge = await post(app, 'files.image', { path: path.join(dir, 'huge.png') })
  assert.equal(huge.statusCode, 413)
  assert.equal(huge.json().code, 'FILES_TOO_LARGE')
  const missing = await post(app, 'files.image', { path: path.join(dir, 'nope.png') })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().code, 'FILES_NOT_FOUND')
})
