import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, beforeEach, afterEach } from 'node:test'

import { StartError } from '../src/errors.ts'
import { readOrCreateToken } from '../src/token.ts'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-token-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

test('creates a 64-hex token once, mode 0600, in a 0700 folder', () => {
  const a = readOrCreateToken(path.join(dir, 'deep/state'))
  assert.match(a.token, /^[0-9a-f]{64}$/)
  assert.equal(a.file, path.join(dir, 'deep/state/token'))
  assert.equal(fs.statSync(a.file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(dir, 'deep/state')).mode & 0o777, 0o700)
  const b = readOrCreateToken(path.join(dir, 'deep/state'))
  assert.equal(b.token, a.token)
})

// Writes the token file with the content and mode, expects the exact refusal, and checks the file is left as it was.
function refused(content: string, mode: number, message: (file: string) => string): void {
  const file = path.join(dir, 'token')
  fs.writeFileSync(file, content, { mode })
  fs.chmodSync(file, mode) // the umask may have narrowed the mode given at creation
  assert.throws(
    () => readOrCreateToken(dir),
    (err: unknown) => {
      assert.ok(err instanceof StartError, String(err))
      assert.equal(err.message, message(file))
      return true
    },
  )
  assert.equal(fs.readFileSync(file, 'utf8'), content)
  assert.equal(fs.statSync(file).mode & 0o777, mode)
}

const notValid = (file: string) => `token file ${file} does not hold a valid token; delete it to have a new one made`

test('a token file that does not hold a 64-hex token is refused, not replaced', () => {
  refused('', 0o600, notValid)
  refused('\n', 0o600, notValid)
  refused('not a token at all\n', 0o600, notValid)
  refused('0123456789abcdef\n', 0o600, notValid)
  refused('0123456789ABCDEF'.repeat(4) + '\n', 0o600, notValid)
  refused('0123456789abcdef'.repeat(4) + 'x\n', 0o600, notValid)
})

test('a token file that other users can access is refused, not changed', () => {
  const token = '0123456789abcdef'.repeat(4) + '\n'
  refused(token, 0o644, (file) => `token file ${file} can be read by other users (mode 0644); run: chmod 600 ${file}`)
  refused(token, 0o640, (file) => `token file ${file} can be read by other users (mode 0640); run: chmod 600 ${file}`)
  refused(token, 0o602, (file) => `token file ${file} can be read by other users (mode 0602); run: chmod 600 ${file}`)
})

test('an existing valid token file with mode 0600 or 0400 is accepted', () => {
  const file = path.join(dir, 'token')
  const token = 'fedcba9876543210'.repeat(4)
  for (const mode of [0o600, 0o400]) {
    fs.rmSync(file, { force: true })
    fs.writeFileSync(file, `  ${token}\n`, { mode })
    assert.deepEqual(readOrCreateToken(dir), { token, file })
  }
})

test('a state folder that cannot be created, or a token file that cannot be read or written, is a StartError', () => {
  const file = path.join(dir, 'file')
  fs.writeFileSync(file, 'x')
  assert.throws(
    () => readOrCreateToken(path.join(file, 'state')),
    (err: unknown) =>
      err instanceof StartError && err.message.startsWith(`cannot create state folder ${path.join(file, 'state')}: `),
  )

  const unreadable = path.join(dir, 'unreadable')
  fs.mkdirSync(path.join(unreadable, 'token'), { recursive: true })
  assert.throws(
    () => readOrCreateToken(unreadable),
    (err: unknown) =>
      err instanceof StartError && err.message.startsWith(`cannot read token file ${path.join(unreadable, 'token')}: `),
  )

  const readOnly = path.join(dir, 'read-only')
  fs.mkdirSync(readOnly, { mode: 0o500 })
  assert.throws(
    () => readOrCreateToken(readOnly),
    (err: unknown) =>
      err instanceof StartError && err.message.startsWith(`cannot create token file ${path.join(readOnly, 'token')}: `),
  )
})
