import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { test, afterEach } from 'node:test'

import { byText, makeModules, within } from './helpers.ts'

const MAIN = path.join(import.meta.dirname, '..', 'src', 'main.ts')
const TMP = path.join(import.meta.dirname, '.tmp')

// A spawned server still running after this is killed, its stderr saying so, so every wait on a child (run, stop,
// logged, the cleanup) ends, and the cleanup fails its test. The longest a server lives in a passing test is about 3 s.
const CHILD_DEADLINE_MS = 20000
// How long a test waits for an answer on a socket.
const WAIT_MS = 2000

interface Result {
  code: number | null
  stdout: string
  stderr: string
}
interface Server {
  child: ChildProcessByStdio<null, Readable, Readable>
  dir: string
  stateDir: string
  out: { stdout: string; stderr: string }
  done: Promise<Result>
  killedAtDeadline: boolean
}

const children = new Set<Server>()

// Kill whatever a test left running, also when an assertion failed, and wait for it to exit. A server the deadline
// killed fails the test, so no test passes through the kill.
afterEach(async () => {
  const killed: string[] = []
  for (const s of children) {
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL')
    await s.done
    if (s.killedAtDeadline) killed.push(s.dir)
  }
  children.clear()
  assert.deepEqual(killed, [], `a server was still running after ${CHILD_DEADLINE_MS} ms and was killed`)
})

function freshDir(): string {
  fs.mkdirSync(TMP, { recursive: true })
  return fs.mkdtempSync(path.join(TMP, 'cli-'))
}

interface SpawnOptions {
  env?: Record<string, string> // added to the environment
  noConfig?: boolean // no --config: the default config is in `dir`/config/argus (XDG_CONFIG_HOME), state in `dir`
}

// Writes the config into a temp folder (stateDir there, port 0 unless given, an empty modules folder unless given)
// and spawns `node src/main.ts --config <file> ...args`. Pass `dir` to reuse a folder (and its state).
function spawnMain(args: string[], config: Record<string, unknown>, dir = freshDir(), opts: SpawnOptions = {}): Server {
  const listen = { port: 0, ...(config.listen as object | undefined) }
  const modulesDir = path.join(dir, 'modules')
  fs.mkdirSync(modulesDir, { recursive: true })
  const full = { stateDir: path.join(dir, 'state'), modulesDir, ...config, listen }
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ARGUS_LOG
  delete env.ARGUS_CONFIG
  // Never the real ~/.config: a start without --config makes the default config there.
  env.XDG_CONFIG_HOME = path.join(dir, 'config')
  Object.assign(env, opts.env)
  let configArgs: string[] = []
  if (opts.noConfig) {
    env.XDG_STATE_HOME = dir
    full.stateDir = path.join(dir, 'argus-server')
  } else {
    const file = path.join(dir, 'argus.config.json')
    fs.writeFileSync(file, JSON.stringify(full, null, 2))
    configArgs = ['--config', file]
  }
  const child = spawn(process.execPath, [MAIN, ...configArgs, ...args], {
    cwd: dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const out = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    out.stdout += d
  })
  child.stderr.setEncoding('utf8').on('data', (d: string) => {
    out.stderr += d
  })
  const deadline = setTimeout(() => {
    server.killedAtDeadline = true
    out.stderr += `\n[test: still running after ${CHILD_DEADLINE_MS} ms, killed]\n`
    child.kill('SIGKILL')
  }, CHILD_DEADLINE_MS)
  const done = new Promise<Result>((resolve) => {
    child.on('close', (code) => {
      clearTimeout(deadline)
      resolve({ code, ...out })
    })
  })
  const server: Server = { child, dir, stateDir: full.stateDir, out, done, killedAtDeadline: false }
  children.add(server)
  return server
}

function run(args: string[], config: Record<string, unknown>, dir?: string): Promise<Result> {
  return spawnMain(args, config, dir).done
}

function lines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l))
}

// Resolves with the first complete JSON line on stdout whose msg is `msg`; rejects if the process exits first.
function logLine(s: Server, msg: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const line = lines(s.out.stdout.slice(0, s.out.stdout.lastIndexOf('\n') + 1)).find((l) => l.msg === msg)
      if (line === undefined) return false
      s.child.stdout.off('data', onData)
      resolve(line)
      return true
    }
    const onData = () => {
      check()
    }
    s.child.stdout.on('data', onData)
    void s.done.then((r) => {
      if (!check()) reject(new Error(`exited ${String(r.code)} before logging "${msg}": ${r.stderr}`))
    })
    check()
  })
}

// Resolves with the port once stdout has the JSON line whose msg is 'listening'.
async function started(s: Server): Promise<number> {
  return (await logLine(s, 'listening')).port as number
}

// Sends the signal and returns the result with how long the exit took.
async function stop(s: Server, signal: NodeJS.Signals): Promise<Result & { ms: number }> {
  const t0 = Date.now()
  s.child.kill(signal)
  const r = await s.done
  return { ...r, ms: Date.now() - t0 }
}

const HANGING_CLOSE = `export default async (app) => { app.addHook('onClose', () => new Promise(() => {})) }`
const MARK_ON_CLOSE = `import fs from 'node:fs'\nexport default async (app, settings) => { app.addHook('onClose', async () => { fs.writeFileSync(settings.marker, 'x') }) }`
const HELLO = fs.readFileSync(path.join(import.meta.dirname, '..', 'modules', 'hello', 'index.ts'), 'utf8')

// The config of a server running hello and a module `mark` that writes the file `marker` in its onClose hook.
async function helloAndMarker(marker: string): Promise<Record<string, unknown>> {
  const modulesDir = await makeModules({ hello: { code: HELLO }, mark: { code: MARK_ON_CLOSE } })
  return { modulesDir, modules: { mark: { settings: { marker } } } }
}

function tokenOf(s: Server): string {
  return fs.readFileSync(path.join(s.stateDir, 'token'), 'utf8').trim()
}

// Completes a WebSocket handshake on hello's echo route over a raw socket, then reads everything and answers nothing,
// not even the close frame.
async function silentWebSocket(port: number, token: string): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  try {
    await within(once(socket, 'connect'), WAIT_MS, 'no connection')
    socket.write(
      [
        'GET /api/hello/echo HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
        `Authorization: Bearer ${token}`,
        '',
        '',
      ].join('\r\n'),
    )
    const [head] = await within(once(socket, 'data'), WAIT_MS, 'no answer to the upgrade')
    assert.match(String(head), /^HTTP\/1\.1 101 /)
  } catch (err) {
    socket.destroy()
    throw err
  }
  socket.on('data', () => {})
  return socket
}

test('token prints the token and nothing else', async () => {
  const dir = freshDir()
  const a = await run(['token'], {}, dir)
  const b = await run(['token'], {}, dir)
  assert.match(a.stdout, /^[0-9a-f]{64}\n$/)
  assert.equal(a.stdout, b.stdout)
  assert.equal(a.code, 0)
  assert.equal(a.stderr, '')
})

test('token and serve both refuse a token file other users can read, without printing the token', async () => {
  const dir = freshDir()
  const file = path.join(dir, 'state', 'token')
  const token = '0123456789abcdef'.repeat(4)
  fs.mkdirSync(path.dirname(file), { mode: 0o700 })
  fs.writeFileSync(file, `${token}\n`)
  fs.chmodSync(file, 0o644)
  for (const command of ['token', 'serve']) {
    const r = await run([command], {}, dir)
    assert.equal(r.code, 1, command)
    assert.equal(r.stderr, `argus: token file ${file} can be read by other users (mode 0644); run: chmod 600 ${file}\n`)
    assert.equal(r.stdout, '')
  }
  assert.equal(fs.readFileSync(file, 'utf8'), `${token}\n`)
})

test('serve starts, logs the token file but not the token, and stops cleanly on SIGTERM', async () => {
  const modulesDir = await makeModules({
    up: {},
    off: {},
    broken: { needs: { stores: ['postgres'] } },
  })
  const s = spawnMain([], { modulesDir, modules: { off: { enabled: false } } })
  const port = await started(s)
  const token = fs.readFileSync(path.join(s.stateDir, 'token'), 'utf8').trim()

  const health = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(WAIT_MS) })
  assert.equal(health.status, 200)
  const status = await fetch(`http://127.0.0.1:${port}/core/status`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(WAIT_MS),
  })
  assert.equal(status.status, 200)

  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, 0)
  const logged = lines(r.stdout)
  const listening = logged.find((l) => l.msg === 'listening')
  assert.equal(listening?.host, '127.0.0.1')
  assert.equal(listening.port, port)
  assert.ok(
    r.stdout.split('\n').some((l) => l.includes(path.join(s.stateDir, 'token'))),
    'a line names the token file',
  )
  assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token), 'the token is never printed')

  const states = logged.filter((l) => l.module !== undefined && l.msg === `module ${String(l.state)}`)
  assert.deepEqual(states.map((l) => [l.module, l.state, l.level]).toSorted(byText), [
    ['broken', 'failed', 50],
    ['off', 'disabled', 30],
    ['up', 'running', 30],
  ])
  assert.equal(states.find((l) => l.module === 'broken')?.error, 'needs postgres, which is not enabled')
})

test('every module is logged once at start, and a module that throws at start is one error line', async () => {
  const modulesDir = await makeModules({
    boom: { code: `export default async () => { throw new Error('kaboom') }` },
    after: { needs: { modules: ['boom'] } },
    up: {},
  })
  const s = spawnMain([], { modulesDir })
  await started(s)
  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, 0)
  const logged = lines(r.stdout)
  const naming = logged.filter((l) => l.level === 50 && (l.module === 'boom' || String(l.msg).includes('boom')))
  assert.equal(naming.length, 1, r.stdout)
  assert.deepEqual(
    [naming[0]?.module, naming[0]?.msg, naming[0]?.error],
    ['boom', 'module failed', 'start failed: kaboom'],
  )
  const perModule = logged
    .filter((l) => l.module !== undefined && l.reqId === undefined)
    .map((l) => [l.module, l.level, l.msg])
  assert.deepEqual(perModule.toSorted(byText), [
    ['after', 50, 'module failed'],
    ['boom', 50, 'module failed'],
    ['up', 30, 'module running'],
  ])
})

test('SIGINT stops cleanly too', async () => {
  const s = spawnMain([], {})
  await started(s)
  assert.equal((await stop(s, 'SIGINT')).code, 0)
})

test('module onClose hooks run on SIGTERM', async () => {
  const dir = freshDir()
  const marker = path.join(dir, 'closed')
  const modulesDir = await makeModules({
    m: {
      code: `import fs from 'node:fs'\nexport default async (app, settings) => { app.addHook('onClose', async () => { fs.writeFileSync(settings.marker, 'x') }) }`,
    },
  })
  const s = spawnMain([], { modulesDir, modules: { m: { settings: { marker } } } }, dir)
  await started(s)
  assert.equal(fs.existsSync(marker), false)
  assert.equal((await stop(s, 'SIGTERM')).code, 0)
  assert.equal(fs.existsSync(marker), true)
})

test('a WebSocket peer that never answers the close frame does not hold up the stop', async () => {
  const dir = freshDir()
  const marker = path.join(dir, 'closed')
  const s = spawnMain([], await helloAndMarker(marker), dir)
  const socket = await silentWebSocket(await started(s), tokenOf(s))
  try {
    const r = await stop(s, 'SIGTERM')
    assert.equal(r.code, 0, r.stdout)
    assert.ok(r.ms < 3000, `took ${r.ms} ms`)
    assert.equal(fs.existsSync(marker), true, 'onClose hooks ran')
  } finally {
    socket.destroy()
  }
})

test('a WebSocket peer that answers the close frame with a protocol error does not fail the stop', async () => {
  const dir = freshDir()
  const marker = path.join(dir, 'closed')
  const s = spawnMain([], await helloAndMarker(marker), dir)
  const port = await started(s)
  const token = tokenOf(s)
  const rude = await silentWebSocket(port, token)
  // Answers the server's close frame with an unmasked close frame (code 1001), which `ws` refuses with an error.
  rude.once('data', () => rude.write(Buffer.from([0x88, 0x02, 0x03, 0xe9])))
  const silent = await silentWebSocket(port, token)
  try {
    const r = await stop(s, 'SIGTERM')
    assert.equal(r.code, 0, r.stdout)
    assert.ok(r.ms < 3000, `took ${r.ms} ms`)
    assert.equal(fs.existsSync(marker), true, 'onClose hooks ran')
  } finally {
    rude.destroy()
    silent.destroy()
  }
})

test('a cooperating WebSocket client still stops fast', async () => {
  const dir = freshDir()
  const marker = path.join(dir, 'closed')
  const s = spawnMain([], await helloAndMarker(marker), dir)
  const port = await started(s)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/hello/echo`, ['argus', `argus-token.${tokenOf(s)}`])
  try {
    const closed = new Promise<number>((resolve) => {
      ws.addEventListener('close', (e) => {
        resolve(e.code)
      })
    })
    await within(
      new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => {
          resolve()
        })
        ws.addEventListener('error', () => {
          reject(new Error('the WebSocket did not open'))
        })
      }),
      WAIT_MS,
      'the WebSocket did not open',
    )
    const r = await stop(s, 'SIGTERM')
    assert.equal(r.code, 0, r.stdout)
    assert.ok(r.ms < 900, `took ${r.ms} ms`)
    assert.equal(await within(closed, WAIT_MS, 'the WebSocket did not close'), 1001)
    assert.equal(fs.existsSync(marker), true, 'onClose hooks ran')
  } finally {
    ws.close()
  }
})

test('a signal during the start ends the process at once, before it listens', async () => {
  const modulesDir = await makeModules({
    slow: {
      code: `export default async (app) => { app.log.info('slow starting'); await new Promise((r) => setTimeout(r, 3000)) }`,
    },
  })
  const s = spawnMain([], { modulesDir })
  await logLine(s, 'slow starting')
  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, null, 'ended by the signal itself')
  assert.ok(r.ms < 1000, `took ${r.ms} ms`)
  assert.ok(!lines(r.stdout).some((l) => l.msg === 'listening'))
})

test('a stop that overruns exits 1', async () => {
  const modulesDir = await makeModules({ hang: { code: HANGING_CLOSE } })
  const s = spawnMain([], { modulesDir, shutdownTimeoutMs: 200 })
  await started(s)
  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, 1)
  assert.ok(r.ms < 2000, `took ${r.ms} ms`)
})

test('a second signal during a stop exits 1 at once', async () => {
  for (const second of ['SIGTERM', 'SIGINT'] as const) {
    const modulesDir = await makeModules({ hang: { code: HANGING_CLOSE } })
    const s = spawnMain([], { modulesDir, shutdownTimeoutMs: 10000 })
    await started(s)
    s.child.kill('SIGTERM')
    await logLine(s, 'stopping')
    const r = await stop(s, second)
    assert.equal(r.code, 1, second)
    assert.ok(r.ms < 1000, `took ${r.ms} ms`)
    assert.ok(
      lines(r.stdout).some((l) => l.level === 50 && l.msg === 'second signal, exiting at once' && l.signal === second),
      r.stdout,
    )
  }
})

test('an uncaught error outside a request stops the server cleanly, with exit code 1', async () => {
  const dir = freshDir()
  const marker = path.join(dir, 'closed')
  const code = `import fs from 'node:fs'
export default async (app, settings) => {
  app.addHook('onClose', async () => { fs.writeFileSync(settings.marker, 'x') })
  app.addHook('onListen', async () => { setTimeout(() => { throw new Error('thrown from a timer') }, 50) })
}`
  const modulesDir = await makeModules({ faulty: { code } })
  const s = spawnMain([], { modulesDir, modules: { faulty: { settings: { marker } } } }, dir)
  const r = await s.done
  assert.equal(r.code, 1, r.stdout)
  assert.equal(fs.existsSync(marker), true, 'onClose hooks ran')
  const logged = lines(r.stdout)
  assert.ok(
    logged.some((l) => l.level === 50 && l.msg === 'stopping after an error'),
    r.stdout,
  )
})

test("a module's invalid route schema stops the start with Fastify's error, which names the route", async () => {
  const modulesDir = await makeModules({
    m: {
      code: `export default async (app) => { app.post('/', { schema: { description: 'a test route', body: { type: 'nope' } } }, async () => 'x') }`,
    },
  })
  const r = await run([], { modulesDir })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Failed building the validation schema for POST: \/api\/m, /)
})

test('refused starts print one line and exit 1', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ lisen: 1 }, /^argus: unknown config key "lisen"\n$/],
    [
      { postgres: { enabled: true, url: 'postgres://a:pw@127.0.0.1:1/x' } },
      /^argus: postgres is enabled but cannot be reached at 127\.0\.0\.1:1: .*\n$/,
    ],
  ]
  for (const [config, line] of cases) {
    const r = await run([], config)
    assert.equal(r.code, 1, JSON.stringify(config))
    assert.match(r.stderr, line)
    assert.ok(!r.stderr.includes('pw'), 'no password in the message')
  }
})

test('operator errors are one line, exit 1', async () => {
  const dir = freshDir()
  const file = path.join(dir, 'file')
  fs.writeFileSync(file, 'x')
  const tokenIsFolder = path.join(dir, 'token-is-folder')
  fs.mkdirSync(path.join(tokenIsFolder, 'token'), { recursive: true })
  const cases: [Record<string, unknown>, Record<string, string>, RegExp][] = [
    [{ stateDir: path.join(file, 'state') }, {}, /^argus: cannot create state folder [^\n]*\n$/],
    [{ stateDir: tokenIsFolder }, {}, /^argus: cannot read token file [^\n]*\n$/],
    [{ modulesDir: file }, {}, /^argus: modulesDir [^\n]* is not a folder\n$/],
    [{}, { ARGUS_LOG: 'loud' }, /^argus: ARGUS_LOG "loud" is not a log level \(one of [^\n]*\)\n$/],
  ]
  for (const [config, env, line] of cases) {
    const r = await spawnMain([], config, freshDir(), { env }).done
    assert.match(r.stderr, line, JSON.stringify({ config, env }))
    assert.equal(r.code, 1, JSON.stringify({ config, env }))
  }
})

test('the start names the config file and the modules folder, and warns when that folder is missing', async () => {
  const dir = freshDir()
  const modulesDir = path.join(dir, 'nowhere')
  const s = spawnMain([], { modulesDir }, dir)
  await started(s)
  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, 0)
  const logged = lines(r.stdout)
  const info = logged.filter(
    (l) =>
      l.msg === 'config file read' && l.config === path.join(dir, 'argus.config.json') && l.modulesDir === modulesDir,
  )
  assert.equal(info.length, 1, r.stdout)
  assert.equal(info[0]?.level, 30)
  const warnings = logged.filter((l) => l.level === 40 && l.modulesDir === modulesDir)
  assert.deepEqual(
    warnings.map((l) => l.msg),
    ['the modules folder does not exist'],
  )
})

test('without a config file the first start makes one from the example, and the next keeps it', async () => {
  // The example names no port, so the server would listen on 7700: hold it, so this test never listens there (when it
  // is already taken, that does too).
  const blocker = net.createServer()
  await new Promise<void>((resolve) =>
    blocker
      .once('error', () => {
        resolve()
      })
      .listen(7700, '127.0.0.1', resolve),
  )
  try {
    const dir = freshDir()
    const file = path.join(dir, 'config', 'argus', 'config.json')
    const first = await spawnMain([], {}, dir, { noConfig: true }).done
    assert.equal(first.code, 1) // port 7700 is held: the start cannot listen
    const logged = lines(first.stdout)
    assert.ok(
      logged.some((l) => l.msg === 'config file created from the example' && l.config === file),
      first.stdout,
    )
    // The modules are the ones beside the core, wherever the config is.
    assert.ok(
      logged.some(
        (l) =>
          l.msg === 'config file read' &&
          l.config === file &&
          l.modulesDir === path.join(import.meta.dirname, '..', 'modules'),
      ),
      first.stdout,
    )
    const example = fs.readFileSync(path.join(import.meta.dirname, '..', 'argus.config.example.json'), 'utf8')
    assert.equal(fs.readFileSync(file, 'utf8'), example)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)

    // A file that is there is the operator's: never replaced.
    fs.writeFileSync(file, '{ "modules": {} }\n')
    const second = await spawnMain([], {}, dir, { noConfig: true }).done
    assert.equal(second.code, 1)
    assert.ok(!lines(second.stdout).some((l) => l.msg === 'config file created from the example'), second.stdout)
    assert.equal(fs.readFileSync(file, 'utf8'), '{ "modules": {} }\n')
  } finally {
    if (blocker.listening) await new Promise((resolve) => blocker.close(resolve))
  }
})

test('init makes the default config once and says what it did', async () => {
  const dir = freshDir()
  const file = path.join(dir, 'config', 'argus', 'config.json')
  const made = await spawnMain(['init'], {}, dir, { noConfig: true }).done
  assert.equal(made.code, 0, made.stderr)
  assert.equal(made.stdout, `argus: config file ${file} created from the example\n`)
  const again = await spawnMain(['init'], {}, dir, { noConfig: true }).done
  assert.equal(again.stdout, `argus: config file ${file} exists, left as it is\n`)
})

test('a port already in use is one line, exit 1', async () => {
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  try {
    const port = (blocker.address() as net.AddressInfo).port
    const r = await run([], { listen: { host: '127.0.0.1', port } })
    assert.match(r.stderr, /^argus: cannot listen on 127\.0\.0\.1:\d+: address already in use\n$/)
    assert.equal(r.code, 1)
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
  }
})

test('usage errors exit 2', async () => {
  for (const args of [['bogus'], ['--config']]) {
    const r = await run(args, {})
    assert.ok(r.stderr.startsWith('usage: '), `${args.join(' ')}: ${r.stderr}`)
    assert.equal(r.code, 2)
  }
})

test('a host beyond loopback is warned about', async () => {
  const s = spawnMain([], { listen: { host: '0.0.0.0' } })
  await started(s)
  const r = await stop(s, 'SIGTERM')
  assert.equal(r.code, 0)
  assert.ok(lines(r.stdout).some((l) => l.level === 40 && String(l.msg).includes('not a loopback address')))
})
