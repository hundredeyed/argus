import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, beforeEach, afterEach } from 'node:test'

import { CORE_MODULES_DIR, configLocation, ensureDefaultConfig, loadConfig, moveLegacyState } from '../src/config.ts'
import { StartError } from '../src/errors.ts'

const env = { HOME: '/home/u' }
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-config-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function writeRaw(relativePath: string, text: string): void {
  const file = path.join(dir, relativePath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
function write(relativePath: string, value: unknown): void {
  writeRaw(relativePath, JSON.stringify(value))
}

// The default config file under `dir`, as XDG_CONFIG_HOME=dir puts it.
const DEFAULT = 'argus/config.json'
const withConfigHome = () => ({ ...env, XDG_CONFIG_HOME: dir })

test('no file: all defaults', () => {
  const c = loadConfig({ cwd: dir, env: { HOME: '/home/u' } })
  assert.deepEqual(c.listen, { host: '127.0.0.1', port: 7700 })
  assert.equal(c.stateDir, '/home/u/.local/state/argus-server')
  assert.equal(c.modulesDir, CORE_MODULES_DIR)
  assert.equal(c.moduleTimeoutMs, 10000)
  assert.equal(c.shutdownTimeoutMs, 10000)
  assert.equal(c.autoRestart, false)
  assert.deepEqual(c.postgres, { enabled: false, url: 'postgres://argus:argus@127.0.0.1:55432/argus' })
  assert.deepEqual(c.redis, { enabled: false, url: 'redis://127.0.0.1:56379' })
  assert.deepEqual(c.modules, {})
})

test('XDG_STATE_HOME wins over HOME', () => {
  assert.equal(loadConfig({ cwd: dir, env: { HOME: '/home/u', XDG_STATE_HOME: '/x' } }).stateDir, '/x/argus-server')
})

test('a partial section keeps the other defaults', () => {
  write(DEFAULT, {
    postgres: { enabled: true },
    listen: { port: 1 },
    modules: { hello: { settings: { greeting: 'hi' } } },
  })
  const c = loadConfig({ cwd: dir, env: withConfigHome() })
  assert.deepEqual(c.postgres, { enabled: true, url: 'postgres://argus:argus@127.0.0.1:55432/argus' })
  assert.deepEqual(c.listen, { host: '127.0.0.1', port: 1 })
  assert.deepEqual(c.modules.hello, { enabled: true, settings: { greeting: 'hi' } })
})

test('relative paths resolve against the config file folder', () => {
  write('sub/c.json', { modulesDir: './m', stateDir: 'state' })
  const c = loadConfig({ path: path.join(dir, 'sub/c.json'), cwd: '/elsewhere', env })
  assert.equal(c.modulesDir, path.join(dir, 'sub/m'))
  assert.equal(c.stateDir, path.join(dir, 'sub/state'))
})

test('ARGUS_CONFIG names the file; opts.path wins over it', () => {
  write('a.json', { listen: { port: 1111 } })
  write('b.json', { listen: { port: 2222 } })
  const a = path.join(dir, 'a.json')
  const b = path.join(dir, 'b.json')
  assert.equal(loadConfig({ cwd: dir, env: { ...env, ARGUS_CONFIG: a } }).listen.port, 1111)
  assert.equal(loadConfig({ path: b, cwd: dir, env: { ...env, ARGUS_CONFIG: a } }).listen.port, 2222)
})

test('refusals name the problem', () => {
  const cases: [unknown, RegExp][] = [
    [{ lisen: {} }, /unknown config key "lisen"/],
    [{ listen: { prot: 1 } }, /unknown config key "listen.prot"/],
    [{ listen: { port: '7700' } }, /^"listen.port" must be integer$/],
    [{ listen: { port: 70000 } }, /^"listen.port" must be <= 65535$/],
    [{ listen: { port: -1 } }, /^"listen.port" must be >= 0$/],
    [{ moduleTimeoutMs: 0 }, /^"moduleTimeoutMs" must be >= 1$/],
    [{ autoRestart: 'yes' }, /^"autoRestart" must be boolean$/],
    [{ postgres: { enabled: 'yes' } }, /^"postgres.enabled" must be boolean$/],
    [{ redis: { url: 5 } }, /^"redis.url" must be string$/],
    [{ modules: { hello: { enabled: 1 } } }, /^"modules.hello.enabled" must be boolean$/],
    [{ modules: { hello: { settings: [] } } }, /^"modules.hello.settings" must be object$/],
    [{ modules: { hello: { extra: 1 } } }, /^unknown config key "modules.hello.extra"$/],
    [{ modules: { 'a\nb': null } }, /^unknown config key "modules.a\nb"$/],
    [[], /must contain a JSON object/],
  ]
  for (const [value, message] of cases) {
    write(DEFAULT, value)
    assert.throws(
      () => loadConfig({ cwd: dir, env: withConfigHome() }),
      (e) => e instanceof StartError && message.test(e.message),
    )
  }
})

test('invalid JSON names the file', () => {
  writeRaw(DEFAULT, '{')
  assert.throws(
    () => loadConfig({ cwd: dir, env: withConfigHome() }),
    (e) => e instanceof StartError && e.message.includes(`${path.join(dir, DEFAULT)} is not valid JSON`),
  )
})

test('a named file that does not exist is refused', () => {
  assert.throws(
    () => loadConfig({ path: path.join(dir, 'missing.json'), cwd: dir, env }),
    (e) => e instanceof StartError && /config file .* does not exist/.test(e.message),
  )
})

test('neither HOME nor XDG_STATE_HOME and no stateDir is refused', () => {
  assert.throws(
    () => loadConfig({ cwd: dir, env: {} }),
    (e) => e instanceof StartError && e.message.includes('stateDir'),
  )
})

test('the default config is in XDG_CONFIG_HOME/argus, else ~/.config/argus; the working folder plays no part', () => {
  assert.deepEqual(configLocation({ cwd: dir, env: { HOME: '/home/u' } }), {
    file: '/home/u/.config/argus/config.json',
    named: false,
  })
  assert.equal(
    configLocation({ cwd: dir, env: { HOME: '/home/u', XDG_CONFIG_HOME: '/x' } }).file,
    '/x/argus/config.json',
  )
  // A relative XDG_CONFIG_HOME is ignored, as the XDG spec says.
  assert.equal(
    configLocation({ cwd: dir, env: { HOME: '/home/u', XDG_CONFIG_HOME: 'rel' } }).file,
    '/home/u/.config/argus/config.json',
  )
  assert.deepEqual(configLocation({ cwd: dir, env: {} }), { file: null, named: false })
  // A config in the working folder is not read.
  write('argus.config.json', { listen: { port: 1 } })
  assert.equal(loadConfig({ cwd: dir, env: withConfigHome() }).listen.port, 7700)
})

test('the modules are beside the core wherever the config is, unless the config names a folder', () => {
  write(DEFAULT, { listen: { port: 1 } })
  assert.equal(loadConfig({ cwd: '/elsewhere', env: withConfigHome() }).modulesDir, CORE_MODULES_DIR)
  write(DEFAULT, { modulesDir: '/abs/mods' })
  assert.equal(loadConfig({ cwd: '/elsewhere', env: withConfigHome() }).modulesDir, '/abs/mods')
})

test('ensureDefaultConfig makes the file from the example once, private, and never replaces it', () => {
  const file = path.join(dir, DEFAULT)
  const example = fs.readFileSync(path.join(import.meta.dirname, '..', 'argus.config.example.json'), 'utf8')
  assert.deepEqual(ensureDefaultConfig({ cwd: dir, env: withConfigHome() }), { file, created: true })
  assert.equal(fs.readFileSync(file, 'utf8'), example)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
  // The example is a config the server accepts, with no store to wait for.
  const c = loadConfig({ cwd: dir, env: withConfigHome() })
  assert.equal(c.postgres.enabled, false)
  assert.equal(c.redis.enabled, false)

  fs.writeFileSync(file, '{}')
  assert.deepEqual(ensureDefaultConfig({ cwd: dir, env: withConfigHome() }), { file, created: false })
  assert.equal(fs.readFileSync(file, 'utf8'), '{}')

  // A named file, or no default location: nothing to make.
  assert.equal(ensureDefaultConfig({ path: path.join(dir, 'x.json'), cwd: dir, env: withConfigHome() }), null)
  assert.equal(ensureDefaultConfig({ cwd: dir, env: {} }), null)
  assert.equal(fs.existsSync(path.join(dir, 'x.json')), false)
})

test('the state folder of the old name, argusjs, is moved to argus-server once, and never over one that is there', () => {
  const home = { HOME: dir }
  const legacy = path.join(dir, '.local/state/argusjs')
  const current = path.join(dir, '.local/state/argus-server')
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'token'), 'old')
  moveLegacyState({ env: home })
  assert.equal(fs.existsSync(legacy), false)
  assert.equal(fs.readFileSync(path.join(current, 'token'), 'utf8'), 'old')
  assert.equal(loadConfig({ cwd: dir, env: home }).stateDir, current)

  // Both there: neither is touched.
  fs.mkdirSync(legacy)
  moveLegacyState({ env: home })
  assert.equal(fs.existsSync(legacy), true)
  assert.equal(fs.readFileSync(path.join(current, 'token'), 'utf8'), 'old')
  // No home: nothing to move.
  moveLegacyState({ env: {} })
})
