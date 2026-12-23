// The operator's command line, cli/src/main.ts, spawned. `status` talks to a server built in this process.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { test, afterEach } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { typeText } from '../cli/src/skills.ts'
import { buildServer } from '../src/server.ts'
import { readOrCreateToken } from '../src/token.ts'
import { coreModules, makeModules, testConfig } from './helpers.ts'

const ARGUS = path.join(import.meta.dirname, '..', 'cli', 'src', 'main.ts')
const TMP = path.join(import.meta.dirname, '.tmp')
// A spawned command still running after this is killed, and its test fails.
const CHILD_DEADLINE_MS = 10000

interface Result {
  code: number | null
  stdout: string
  stderr: string
}

interface Running {
  child: ReturnType<typeof spawn>
  out: { stdout: string; stderr: string }
  done: Promise<Result>
}

const running = new Set<Running>()

// Spawns `argus ...args` in `cwd`. The config is `cwd`/argus.config.json (ARGUS_CONFIG; pass ARGUS_CONFIG: '' for the
// default one, which is then in `cwd`/config-home/argus, never the real ~/.config). XDG_STATE_HOME is inside `cwd`,
// so a config without stateDir keeps its state there. HOME is a folder no test path is in, so paths print in full.
function spawnArgus(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Running {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_STATE_HOME: path.join(cwd, 'xdg'),
    XDG_CONFIG_HOME: path.join(cwd, 'config-home'),
    HOME: path.join(cwd, 'home'),
    ARGUS_CONFIG: path.join(cwd, 'argus.config.json'),
    ...extraEnv,
  }
  delete env.FORCE_COLOR
  delete env.ARGUS_LOG
  const child = spawn(process.execPath, [ARGUS, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const out = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (d: string) => (out.stdout += d))
  child.stderr.setEncoding('utf8').on('data', (d: string) => (out.stderr += d))
  const deadline = setTimeout(() => {
    out.stderr += `\n[test: still running after ${CHILD_DEADLINE_MS} ms, killed]\n`
    child.kill('SIGKILL')
  }, CHILD_DEADLINE_MS)
  const done = new Promise<Result>((resolve) => {
    child.on('close', (code) => {
      clearTimeout(deadline)
      resolve({ code, ...out })
    })
  })
  const r: Running = { child, out, done }
  running.add(r)
  return r
}

const argus = (args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<Result> =>
  spawnArgus(args, cwd, extraEnv).done

// The first JSON log line on stdout whose msg is `msg`; rejects if the process ends first.
function logLine(r: Running, msg: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const find = () => {
      const complete = r.out.stdout.slice(0, r.out.stdout.lastIndexOf('\n') + 1)
      for (const line of complete.split('\n')) {
        if (line === '') continue
        const entry = JSON.parse(line) as Record<string, unknown>
        if (entry.msg === msg) return entry
      }
      return undefined
    }
    const onData = () => {
      const entry = find()
      if (entry !== undefined) {
        r.child.stdout?.off('data', onData)
        resolve(entry)
      }
    }
    r.child.stdout?.on('data', onData)
    void r.done.then((result) => {
      const entry = find()
      if (entry === undefined)
        reject(new Error(`ended (${String(result.code)}) before logging "${msg}": ${result.stderr}`))
      else resolve(entry)
    })
    onData()
  })
}

function freshDir(): string {
  fs.mkdirSync(TMP, { recursive: true })
  return fs.mkdtempSync(path.join(TMP, 'argus-cli-'))
}

function writeConfig(dir: string, config: Record<string, unknown>): string {
  const file = path.join(dir, 'argus.config.json')
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  return file
}

// The rows of the modules table (a, b and c), cut into cells: the icon, then the columns. A failed module's reason,
// on the line under its row, is added as the last cell.
function tableRows(stdout: string): string[][] {
  const rows: string[][] = []
  for (const line of stdout.split('\n')) {
    const reason = /^ {3}└ (.*)$/.exec(line)?.[1]
    const last = rows.at(-1)
    if (reason !== undefined && last !== undefined) last.push(reason)
    else if (/^[●✗○◌] {2}[abc] /.test(line)) rows.push(line.split(/\s{2,}/))
  }
  return rows
}

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'))

// a needs b; c needs postgres.
const threeModules = () =>
  makeModules({ a: { needs: { modules: ['b'] } }, b: {}, c: { needs: { stores: ['postgres'] } } })

const apps = new Set<FastifyInstance>()
afterEach(async () => {
  for (const app of apps) await app.close()
  apps.clear()
  // Whatever a test left running is killed, also when an assertion failed.
  for (const r of running) {
    if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGKILL')
    await r.done
  }
  running.clear()
  // Background servers a test started and did not stop.
  for (const stateDir of backgrounds) {
    try {
      const { pid } = JSON.parse(fs.readFileSync(path.join(stateDir, 'server.pid'), 'utf8')) as { pid: number }
      process.kill(pid, 'SIGKILL')
    } catch {
      // stopped already
    }
  }
  backgrounds.clear()
})

const backgrounds = new Set<string>()

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A folder whose config runs the three modules on any free port, its state in `state`.
async function backgroundDir(): Promise<{ dir: string; stateDir: string }> {
  const dir = freshDir()
  writeConfig(dir, { listen: { port: 0 }, stateDir: 'state', modulesDir: await threeModules() })
  const stateDir = path.join(dir, 'state')
  backgrounds.add(stateDir)
  return { dir, stateDir }
}

const startedPid = (stdout: string): number => {
  const pid = /^✓ (?:started|restarted) the server in the background \(pid (\d+)\)$/m.exec(stdout)?.[1]
  assert.ok(pid !== undefined, stdout)
  return Number(pid)
}

// A listening server, and a config file in a fresh folder that names its port, state and modules.
async function serving(
  modules: Record<string, unknown> = {},
  modulesFolder?: string,
): Promise<{ dir: string; file: string; port: number }> {
  const dir = freshDir()
  const modulesDir = modulesFolder ?? (await threeModules())
  const config = testConfig({ modulesDir, stateDir: path.join(dir, 'state'), modules: modules as never })
  const app = await buildServer({ config, token: readOrCreateToken(config.stateDir).token })
  apps.add(app)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  assert.ok(typeof address === 'object' && address !== null)
  const file = writeConfig(dir, { listen: { port: address.port }, stateDir: 'state', modulesDir, modules })
  return { dir, file, port: address.port }
}

test('modules shows what the next start would run, without a server', async () => {
  const dir = freshDir()
  writeConfig(dir, { modulesDir: await threeModules() })
  const r = await argus(['modules'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(tableRows(r.stdout), [
    ['●', 'a', '0.1.0', 'starts', 'b', 'the a test module'],
    ['●', 'b', '0.1.0', 'starts', 'the b test module'],
    ['✗', 'c', '0.1.0', 'fails', 'postgres', 'the c test module', 'needs postgres, which is not enabled'],
  ])

  const json = await argus(['modules', '--json'], dir)
  assert.equal(json.code, 0, json.stderr)
  const listed = JSON.parse(json.stdout).modules.map((m: any) => [m.name, m.nextStart, m.error])
  assert.deepEqual(listed, [
    ['a', 'starts', undefined],
    ['b', 'starts', undefined],
    ['c', 'fails', 'needs postgres, which is not enabled'],
  ])
})

test('the module table lists the disabled modules last', async () => {
  const dir = freshDir()
  writeConfig(dir, { modulesDir: await threeModules(), modules: { a: { enabled: false } } })
  const r = await argus(['modules'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    tableRows(r.stdout).map((row) => [row[1], row[3]]),
    [
      ['b', 'starts'],
      ['c', 'fails'],
      ['a', 'disabled'],
    ],
  )
})

test('the first command makes the default config from the example, beside no modules of its own', async () => {
  const dir = freshDir()
  const file = path.join(dir, 'config-home', 'argus', 'config.json')
  const example: unknown = readJson(path.join(import.meta.dirname, '..', 'argus.config.example.json'))
  const r = await argus(['disable', 'notes'], dir, { ARGUS_CONFIG: '' })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stderr, `argus: created config file ${file} from the example\n`)
  assert.equal(r.stdout.split('\n')[0], `✓ disabled notes in ${file}`)
  // The modules are the core's own, hello and notes, whatever folder the config is in.
  assert.match(r.stdout, /^ {2}notes: fails → disabled$/m)
  const withNotes = example as { modules: Record<string, unknown> }
  assert.deepEqual(readJson(file), { ...withNotes, modules: { ...withNotes.modules, notes: { enabled: false } } })

  const again = await argus(['modules'], dir, { ARGUS_CONFIG: '' })
  assert.equal(again.code, 0, again.stderr)
  assert.equal(again.stderr, '')
  assert.match(again.stdout, /^● {2}hello +0\.2\.1 +starts +The example module$/m)
  assert.match(again.stdout, /^○ {2}notes +0\.2\.1 +disabled +hello, postgres +Short text notes kept in Postgres/m)
})

test('disable says what the next start changes', async () => {
  const dir = freshDir()
  const file = writeConfig(dir, { modulesDir: await threeModules() })
  const r = await argus(['disable', 'b'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout.split('\n')[0], `✓ disabled b in ${file}`)
  assert.match(r.stdout, /^ {2}a: starts → fails \(needs module "b", which is disabled\)$/m)
  assert.match(r.stdout, /^ {2}b: starts → disabled$/m)
  // No server runs for this config.
  assert.match(r.stdout, /^○ the server is not running: the change applies when it starts$/m)
  assert.deepEqual((readJson(file) as { modules: unknown }).modules, { b: { enabled: false } })
})

test('enable and disable keep the rest of the file, the settings and the file mode', async () => {
  const dir = freshDir()
  const modulesDir = await threeModules()
  const original = {
    modulesDir,
    listen: { port: 7711 },
    modules: { a: { settings: { x: 1 } }, b: { enabled: false } },
  }
  const file = writeConfig(dir, original)
  fs.chmodSync(file, 0o600)

  assert.equal((await argus(['disable', 'a'], dir)).code, 0)
  assert.deepEqual(readJson(file), {
    ...original,
    modules: { a: { settings: { x: 1 }, enabled: false }, b: { enabled: false } },
  })
  assert.equal((await argus(['enable', 'a'], dir)).code, 0)
  assert.equal((await argus(['enable', 'b'], dir)).code, 0)
  // Enabled is the default: the key goes, and an entry with nothing else in it goes too.
  assert.deepEqual(readJson(file), { ...original, modules: { a: { settings: { x: 1 } } } })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')),
    [],
  )
})

test('enable or disable of a module already so leaves the file alone', async () => {
  const dir = freshDir()
  const file = writeConfig(dir, { modulesDir: await threeModules(), modules: { b: { enabled: false } } })
  const before = fs.readFileSync(file, 'utf8')
  const r = await argus(['disable', 'b'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, `○ b is already disabled in ${file}\n`)
  const none = await argus(['enable', 'a'], dir)
  assert.equal(none.stdout, `○ a is already enabled in ${file}\n`)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('a module that is not in the modules folder is refused, naming the ones that are', async () => {
  const dir = freshDir()
  writeConfig(dir, { modulesDir: await threeModules() })
  const r = await argus(['disable', 'nope'], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^argus: no module named "nope" in .* \(it has a, b, c\)$/m)
})

test('a config the server would refuse is refused and not edited', async () => {
  const dir = freshDir()
  const file = writeConfig(dir, { modulesDir: await threeModules(), lisen: {} })
  const before = fs.readFileSync(file, 'utf8')
  const r = await argus(['disable', 'a'], dir)
  assert.equal(r.code, 1)
  assert.equal(r.stderr, 'argus: unknown config key "lisen"\n')
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('status shows what the server runs, and the config changes it does not run yet', async () => {
  const { dir } = await serving({ c: { enabled: false } })
  const r = await argus(['status'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^stores {3}○ postgres off {3}○ redis off$/m)
  assert.deepEqual(tableRows(r.stdout), [
    ['●', 'a', '0.1.0', 'running', 'b', 'the a test module'],
    ['●', 'b', '0.1.0', 'running', 'the b test module'],
    ['○', 'c', '0.1.0', 'disabled', 'postgres', 'the c test module'],
  ])
  assert.match(r.stdout, /\n✓ the server runs the config as it is\n$/)

  assert.equal((await argus(['disable', 'b'], dir)).code, 0)
  assert.equal((await argus(['enable', 'c'], dir)).code, 0)
  const after = await argus(['status', '--json'], dir)
  assert.equal(after.code, 0, after.stderr)
  assert.deepEqual(JSON.parse(after.stdout).pending, [
    'b: disabled in the config, running on the server',
    'c: enabled in the config, disabled on the server',
  ])
})

test('status names a server that is not running, and makes no token', async () => {
  const dir = freshDir()
  // A port that was free a moment ago.
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  assert.ok(typeof address === 'object' && address !== null)
  await new Promise((resolve) => probe.close(resolve))
  writeConfig(dir, { listen: { port: address.port }, stateDir: 'state', modulesDir: await threeModules() })

  const none = await argus(['status'], dir)
  assert.equal(none.code, 1)
  assert.match(none.stderr, /^argus: no token in .*state: no server has started with this config$/m)
  assert.equal(fs.existsSync(path.join(dir, 'state')), false)

  readOrCreateToken(path.join(dir, 'state'))
  const down = await argus(['status'], dir)
  assert.equal(down.code, 1)
  assert.equal(
    down.stderr,
    `argus: no server is listening at 127.0.0.1:${String(address.port)}: is it running, with this config?\n`,
  )
})

test('status with the token of another state folder says so, without the token', async () => {
  const { dir, file, port } = await serving()
  const config = readJson(file) as Record<string, unknown>
  writeConfig(dir, { ...config, stateDir: 'other' })
  const { token } = readOrCreateToken(path.join(dir, 'other'))
  const r = await argus(['status'], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, new RegExp(`^argus: the server at 127\\.0\\.0\\.1:${String(port)} refused the token in `))
  assert.doesNotMatch(r.stderr + r.stdout, new RegExp(token))
})

test('token prints the token of the config state folder', async () => {
  const dir = freshDir()
  writeConfig(dir, { stateDir: 'state' })
  const r = await argus(['token'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, fs.readFileSync(path.join(dir, 'state', 'token'), 'utf8'))
})

test('a wrong command line names the reason first and exits with 2', async () => {
  const dir = freshDir()
  for (const [args, reason] of [
    [['--json'], 'no command given'],
    [['launch'], 'unknown command "launch"'],
    [['disable'], 'disable needs a module name'],
    [['enable', 'a', 'b'], 'unexpected argument "b"'],
    [['settings', 'autoRestart', 'on', 'now'], 'unexpected argument "now"'],
    [['version', 'now'], 'unexpected argument "now"'],
    [['token', '--json'], '--json does not apply to token'],
    [['status', '-f'], '-f and -n apply only to logs'],
    [['logs', '-n', 'many'], '-n takes a number of lines, not "many"'],
  ] as const) {
    const r = await argus([...args], dir)
    assert.equal(r.code, 2, args.join(' '))
    assert.equal(r.stderr, `argus: ${reason}\nRun argus --help for the commands.\n`)
    assert.equal(r.stdout, '')
  }
})

const AGENT_NOTE = 'AI agent? Run argus skill for detailed instructions.\n'

test('argus alone says what it is, lists the commands, and points to --help and, for agents, --skill', async () => {
  const r = await argus([], freshDir())
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^argus \d+\.\d+\.\d+ — the command line of the Argus server\n/)
  // A short help: every command, then the pointer to the full one.
  for (const command of ['status', 'modules', 'enable <module>', 'disable <module>', 'token']) {
    assert.match(r.stdout, new RegExp(`^ {2}${command} `, 'm'))
  }
  assert.match(r.stdout, /\nRun argus --help for the options and details\.\n/)
  assert.ok(r.stdout.endsWith(AGENT_NOTE), r.stdout)
})

test('--help lists every command and ends with the note for agents', async () => {
  for (const flag of ['--help', '-h']) {
    const r = await argus([flag], freshDir())
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^usage: argus <command>/)
    for (const command of ['status', 'modules', 'enable <module>', 'disable <module>', 'token']) {
      assert.match(r.stdout, new RegExp(`^ {2}${command} `, 'm'))
    }
    assert.ok(r.stdout.endsWith(`\n\n${AGENT_NOTE}`), r.stdout)
  }
})

test('serve runs the server in its own process until SIGINT stops it cleanly', async () => {
  const dir = freshDir()
  writeConfig(dir, { listen: { port: 0 }, stateDir: 'state', modulesDir: await threeModules() })
  const server = spawnArgus(['serve'], dir)
  const listening = await logLine(server, 'listening')
  assert.equal(typeof listening.port, 'number')
  const base = `http://127.0.0.1:${String(listening.port)}`
  assert.equal((await fetch(`${base}/healthz`)).status, 200)
  const token = fs.readFileSync(path.join(dir, 'state', 'token'), 'utf8').trim()
  const status = await fetch(`${base}/core/status`, { headers: { authorization: `Bearer ${token}` } })
  const names = ((await status.json()) as { modules: { name: string; state: string }[] }).modules.map((m) => [
    m.name,
    m.state,
  ])
  assert.deepEqual(names, [
    ['a', 'running'],
    ['b', 'running'],
    ['c', 'failed'],
  ])

  server.child.kill('SIGINT')
  const result = await server.done
  assert.equal(result.code, 0, result.stderr)
  assert.ok(await logLine(server, 'stopped'))
})

test('serve refuses a start as the server does, in one line', async () => {
  const dir = freshDir()
  writeConfig(dir, { lisen: {} })
  const bad = await argus(['serve'], dir)
  assert.equal(bad.code, 1)
  assert.equal(bad.stderr, 'argus: unknown config key "lisen"\n')

  // A port that is taken.
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const address = blocker.address()
  assert.ok(typeof address === 'object' && address !== null)
  try {
    writeConfig(dir, { listen: { port: address.port }, stateDir: 'state', modulesDir: await threeModules() })
    const taken = await argus(['serve'], dir)
    assert.equal(taken.code, 1)
    assert.equal(taken.stderr, `argus: cannot listen on 127.0.0.1:${String(address.port)}: address already in use\n`)
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
  }
})

test('start runs the server in the background; status, logs and stop find it', async () => {
  const { dir, stateDir } = await backgroundDir()
  const started = await argus(['start'], dir)
  assert.equal(started.code, 0, started.stderr)
  const pid = startedPid(started.stdout)
  assert.ok(isAlive(pid))
  assert.deepEqual(tableRows(started.stdout), [
    ['●', 'a', '0.1.0', 'running', 'b', 'the a test module'],
    ['●', 'b', '0.1.0', 'running', 'the b test module'],
    ['✗', 'c', '0.1.0', 'failed', 'postgres', 'the c test module', 'needs postgres, which is not enabled'],
  ])
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, 'server.pid'), 'utf8')) as { port: number }
  assert.equal((await fetch(`http://127.0.0.1:${String(port)}/healthz`)).status, 200)

  // The config asks for any free port: status finds the one the background server got.
  const status = await argus(['status'], dir)
  assert.equal(status.code, 0, status.stderr)
  assert.match(status.stdout, new RegExp(`^process {2}pid ${String(pid)}, started with argus start `, 'm'))

  const logs = await argus(['logs', '-n', '1000'], dir)
  assert.equal(logs.code, 0, logs.stderr)
  assert.match(logs.stdout, /"msg":"listening"/)

  const again = await argus(['start'], dir)
  assert.equal(again.code, 1)
  assert.match(again.stderr, new RegExp(`^argus: a server is already running for this config \\(pid ${String(pid)} `))

  const stopped = await argus(['stop'], dir)
  assert.equal(stopped.code, 0, stopped.stderr)
  assert.equal(stopped.stdout, `✓ stopped the server (pid ${String(pid)})\n`)
  assert.equal(isAlive(pid), false)
  assert.equal(fs.existsSync(path.join(stateDir, 'server.pid')), false)
  // The server stopped cleanly: its log ends with it.
  assert.match(fs.readFileSync(path.join(stateDir, 'server.log'), 'utf8'), /"msg":"stopped"/)

  const none = await argus(['stop'], dir)
  assert.equal(none.code, 0)
  assert.equal(none.stdout, '○ no server started with argus start is running for this config\n')
})

test('restart stops the background server and starts a new one, keeping the last log', async () => {
  const { dir, stateDir } = await backgroundDir()
  const first = startedPid((await argus(['start'], dir)).stdout)
  const restarted = await argus(['restart'], dir)
  assert.equal(restarted.code, 0, restarted.stderr)
  const second = startedPid(restarted.stdout)
  assert.notEqual(second, first)
  assert.equal(isAlive(first), false)
  assert.match(fs.readFileSync(path.join(stateDir, 'server.log.1'), 'utf8'), /"msg":"stopped"/)
  assert.equal((await argus(['stop'], dir)).code, 0)
})

test('start reports a server that cannot start, with its own reason, and leaves no pid file', async () => {
  const { dir, stateDir } = await backgroundDir()
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const address = blocker.address()
  assert.ok(typeof address === 'object' && address !== null)
  try {
    writeConfig(dir, { listen: { port: address.port }, stateDir: 'state', modulesDir: await threeModules() })
    const r = await argus(['start'], dir)
    assert.equal(r.code, 1)
    assert.equal(r.stderr, `argus: cannot listen on 127.0.0.1:${String(address.port)}: address already in use\n`)
    assert.equal(fs.existsSync(path.join(stateDir, 'server.pid')), false)
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
  }
})

test('a pid file that names no argus server is ignored and removed', async () => {
  const { dir, stateDir } = await backgroundDir()
  fs.mkdirSync(stateDir, { recursive: true })
  // This test's own process: alive, but not `argus serve`.
  fs.writeFileSync(path.join(stateDir, 'server.pid'), JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: 1 }))
  const r = await argus(['stop'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout, '○ no server started with argus start is running for this config\n')
  assert.equal(fs.existsSync(path.join(stateDir, 'server.pid')), false)
  assert.ok(isAlive(process.pid))
})

test('logs prints the last complete lines, none for -n 0, whatever their length', async () => {
  const dir = freshDir()
  writeConfig(dir, { stateDir: 'state', listen: { port: 0 } })
  fs.mkdirSync(path.join(dir, 'state'))
  const file = path.join(dir, 'state', 'server.log')
  // More than one read of the file's end holds, characters of several bytes across every boundary, an empty line.
  const lines = Array.from({ length: 3000 }, (_, i) => `${String(i)} ${'я€😀'.repeat(i % 50)}`)
  lines.push('ж'.repeat(200_000), '', 'the last')
  fs.writeFileSync(file, `${lines.join('\n')}\na line still being wr`)
  const shown = async (n: number) => {
    const r = await argus(['logs', '-n', String(n)], dir)
    assert.equal(r.code, 0, r.stderr)
    return r.stdout
  }
  assert.equal(await shown(0), '')
  assert.equal(await shown(1), 'the last\n')
  assert.equal(await shown(4), `${lines.slice(-4).join('\n')}\n`)
  assert.equal(await shown(2000), `${lines.slice(-2000).join('\n')}\n`)
  assert.equal(await shown(100_000), `${lines.join('\n')}\n`, 'more than there are: every one')
  fs.writeFileSync(file, 'no line yet')
  assert.equal(await shown(40), '')
})

test('logs -f prints what is added, a character written in two parts whole, and goes on in a new log', async () => {
  const dir = freshDir()
  writeConfig(dir, { stateDir: 'state', listen: { port: 0 } })
  fs.mkdirSync(path.join(dir, 'state'))
  const file = path.join(dir, 'state', 'server.log')
  fs.writeFileSync(file, 'old\npart')
  const r = spawnArgus(['logs', '-f', '-n', '1'], dir)
  const until = async (text: string) => {
    const deadline = Date.now() + 8000
    while (r.out.stdout !== text) {
      assert.ok(Date.now() < deadline, `printed ${JSON.stringify(r.out.stdout)}, not ${JSON.stringify(text)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  await until('old\n')
  const euro = Buffer.from('€')
  fs.appendFileSync(file, Buffer.concat([Buffer.from('ial '), euro.subarray(0, 1)]))
  // Longer than one poll, so the two parts of the character are read apart.
  await new Promise((resolve) => setTimeout(resolve, 600))
  fs.appendFileSync(file, Buffer.concat([euro.subarray(1), Buffer.from('\n')]))
  await until('old\npartial €\n')
  fs.renameSync(file, `${file}.1`)
  fs.writeFileSync(file, 'new\n')
  await until('old\npartial €\nnew\n')
  r.child.kill('SIGKILL')
  await r.done
})

test('logs without a background server says where logs are', async () => {
  const dir = freshDir()
  writeConfig(dir, { stateDir: 'state' })
  const r = await argus(['logs'], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^argus: no log in .*state: argus start writes one; argus serve logs to its terminal\n$/)
})

test('with a background server, disable says a restart is needed, and modules marks the module until then', async () => {
  const { dir } = await backgroundDir()
  assert.equal((await argus(['start'], dir)).code, 0)
  const r = await argus(['disable', 'b'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^↻ restart needed to apply it: argus restart$/m)
  assert.match(r.stdout, /^ {2}or let enable and disable do it: argus settings autoRestart on$/m)

  const before = await argus(['modules', '--json'], dir)
  assert.equal(before.code, 0, before.stderr)
  const listed = JSON.parse(before.stdout) as { pending: string[]; modules: { name: string; restartNeeded: boolean }[] }
  assert.deepEqual(listed.pending, ['b: disabled in the config, running on the server'])
  assert.deepEqual(
    listed.modules.map((m) => [m.name, m.restartNeeded]),
    [
      ['a', false],
      ['b', true],
      ['c', false],
    ],
  )
  const table = await argus(['modules'], dir)
  assert.match(table.stdout, /^○ {2}b +0\.1\.0 +disabled +↻ restart +the b test module$/m)
  assert.match(table.stdout, /^⚠ the running server does not run this config yet:$/m)

  assert.equal((await argus(['restart'], dir)).code, 0)
  const after = JSON.parse((await argus(['modules', '--json'], dir)).stdout) as { pending: string[] }
  assert.deepEqual(after.pending, [])
  assert.equal((await argus(['stop'], dir)).code, 0)
})

test('with autoRestart on, enable and disable restart the background server at once', async () => {
  const { dir } = await backgroundDir()
  const first = startedPid((await argus(['start'], dir)).stdout)
  assert.equal((await argus(['settings', 'autoRestart', 'on'], dir)).code, 0)
  const r = await argus(['disable', 'b'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^autoRestart is on: restarting the background server$/m)
  const second = startedPid(r.stdout)
  assert.notEqual(second, first)
  const status = JSON.parse((await argus(['status', '--json'], dir)).stdout) as {
    pending: string[]
    status: { modules: { name: string; state: string }[] }
  }
  assert.deepEqual(status.pending, [])
  assert.equal(status.status.modules.find((m) => m.name === 'b')?.state, 'disabled')
  assert.equal((await argus(['stop'], dir)).code, 0)
})

test('settings lists, shows and sets autoRestart, keeping a default out of the file', async () => {
  const dir = freshDir()
  const file = writeConfig(dir, { listen: { port: 7711 }, modulesDir: await threeModules() })
  const list = await argus(['settings'], dir)
  assert.equal(list.code, 0, list.stderr)
  assert.match(list.stdout, /^autoRestart {2}off {4}enable and disable restart the background server at once$/m)

  const on = await argus(['settings', 'autoRestart', 'on'], dir)
  assert.equal(on.code, 0, on.stderr)
  assert.equal(on.stdout, `✓ autoRestart on in ${file}\n`)
  assert.equal((readJson(file) as { autoRestart: unknown }).autoRestart, true)
  assert.equal((await argus(['settings', 'autoRestart'], dir)).stdout, 'autoRestart  on\n')
  assert.equal((await argus(['settings', 'autoRestart', 'true'], dir)).stdout, '○ autoRestart is already on\n')

  assert.equal((await argus(['settings', 'autoRestart', 'off'], dir)).code, 0)
  assert.equal('autoRestart' in (readJson(file) as object), false)
  assert.equal((readJson(file) as { listen: { port: number } }).listen.port, 7711)

  const bad = await argus(['settings', 'autoRestart', 'maybe'], dir)
  assert.equal(bad.code, 1)
  assert.equal(bad.stderr, 'argus: autoRestart takes on or off, not "maybe"\n')
  const unknown = await argus(['settings', 'colour'], dir)
  assert.equal(unknown.code, 1)
  assert.equal(unknown.stderr, 'argus: no setting "colour" (there is autoRestart)\n')
})

const EXAMPLES = coreModules()

test("skill prints a module's endpoints as Markdown, from the running server", async () => {
  const { dir, port } = await serving({}, EXAMPLES)
  const r = await argus(['skill', 'hello'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^# hello 0\.2\.1\n\nThe example module: /)
  assert.match(r.stdout, /^- state: running$/m)
  assert.match(r.stdout, new RegExp(`^- served at: http://127\\.0\\.0\\.1:${String(port)}/api/hello/$`, 'm'))
  assert.match(
    r.stdout,
    /^### GET \/api\/hello\/\n\nGreets the world with the greeting from the settings\.\n\n- answers 200: `\{ message: string \}`$/m,
  )
  assert.match(r.stdout, /^### GET \/api\/hello\/echo \(WebSocket\)$/m)

  const json = JSON.parse((await argus(['skill', 'hello', '--json'], dir)).stdout) as { endpoints: unknown[] }
  assert.equal(json.endpoints.length, 2)

  // notes needs Postgres, which is off: it failed before its code ran, so its endpoints are not known.
  const notes = await argus(['skill', 'notes'], dir)
  assert.match(notes.stdout, /^Not known: the module failed before its code ran\./m)

  const nope = await argus(['skill', 'nope'], dir)
  assert.equal(nope.code, 1)
  assert.equal(nope.stderr, 'argus: no module named "nope"\n')
})

test('skill without a server says so', async () => {
  const dir = freshDir()
  writeConfig(dir, { listen: { port: 7711 }, stateDir: 'state' })
  const r = await argus(['skill', 'hello'], dir)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^argus: no token in .*: no server has started with this config\n$/)
})

test('typeText writes a JSON schema as a short type', () => {
  assert.equal(
    typeText({
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', minimum: 1 },
        text: { type: 'string', minLength: 1, maxLength: 100 },
        tags: { type: 'array', items: { type: 'string' } },
        kind: { anyOf: [{ const: 'a' }, { const: 'b' }] },
      },
    }),
    '{ id: integer (1..), text?: string (1..100), tags?: string[], kind?: "a" | "b" }',
  )
  assert.equal(typeText({ type: ['string', 'null'] }), 'string | null')
  assert.equal(
    typeText({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] } }),
    '(string | integer)[]',
  )
  assert.equal(typeText({ type: 'object' }), 'object')
  assert.equal(typeText(undefined), 'unknown')
})

test('skill against a server older than the route says to restart it, not what Fastify said', async () => {
  const dir = freshDir()
  // A server that has every route but this one answers Fastify's own 404, which has no code.
  const old = http.createServer((_request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ message: 'Route GET:/core/skill not found', error: 'Not Found', statusCode: 404 }))
  })
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve))
  const address = old.address()
  assert.ok(typeof address === 'object' && address !== null)
  try {
    writeConfig(dir, { listen: { port: address.port }, stateDir: 'state' })
    readOrCreateToken(path.join(dir, 'state'))
    const older = `the server at 127.0.0.1:${String(address.port)} runs an older argus that has no GET /core/skill`
    const r = await argus(['skill', 'hello'], dir)
    assert.equal(r.code, 1)
    assert.equal(r.stderr, `argus: ${older}/hello: restart it to run this one (argus restart)\n`)
    // The overview still gives the instructions, and says why it has no endpoints.
    const overview = await argus(['skill'], dir)
    assert.equal(overview.code, 0, overview.stderr)
    assert.ok(
      overview.stdout.includes(`The server of this config could not be asked (${older}: restart it`),
      overview.stdout.slice(0, 400),
    )
  } finally {
    await new Promise((resolve) => old.close(resolve))
  }
})

const DOCUMENTED = `
import { Type } from '@fastify/type-provider-typebox'
export const settings = Type.Object(
  { greeting: Type.String({ default: 'hello', description: 'What to say.', examples: ['hi'] }) },
  { additionalProperties: false },
)
const Said = Type.Object({ said: Type.String() }, { examples: [{ said: 'hello' }] })
export default async (app, s) => {
  app.post('/', { schema: { description: 'Says it.', body: Said, response: { 200: Said } } }, async () => ({ said: s.greeting }))
}
`
const FULL_DOC = '## Purpose\n\nTo say things.\n\n## Problem\n\nSilence.\n\n## Examples\n\nSay it.\n'

test('check reports each module against the contract, and exits 1 when one breaks it', async () => {
  const dir = freshDir()
  const modulesDir = await makeModules({
    good: { code: DOCUMENTED, doc: FULL_DOC },
    bare: {
      code: `export default async (app) => { app.get('/', async () => 'x') }`,
    },
    thin: { doc: '## Purpose\n\nOnly this.\n' },
    stored: { needs: { stores: ['postgres'] }, doc: null },
  })
  writeConfig(dir, { stateDir: 'state', modulesDir })
  const r = await argus(['check'], dir)
  assert.equal(r.code, 1, r.stderr)
  assert.match(
    r.stdout,
    /^✗ bare 0\.1\.0\n {2}✗ route GET \/api\/bare\/ has no schema\.description: say what every endpoint does$/m,
  )
  assert.match(r.stdout, /^✓ good 0\.1\.0\n\n/m)
  assert.match(
    r.stdout,
    /^✓ thin 0\.1\.0\n {2}⚠ MODULE\.md has no "## Problem" section\n {2}⚠ MODULE\.md has no "## Examples" section$/m,
  )
  assert.match(
    r.stdout,
    /^ {2}⚠ MODULE\.md is missing: write it with the argus-module-docs skill\n {2}⚠ not started \(needs postgres, which is not enabled\): /m,
  )
  assert.match(r.stdout, /^✗ 1 module\(s\) break the contract$/m)

  const one = await argus(['check', 'good', '--json'], dir)
  assert.equal(one.code, 0, one.stderr)
  assert.deepEqual(JSON.parse(one.stdout).modules, [
    { name: 'good', version: '0.1.0', errors: [], warnings: [], tips: [] },
  ])
  const nope = await argus(['check', 'nope'], dir)
  assert.equal(nope.code, 1)
  assert.match(nope.stderr, /^argus: no module named "nope" in .* \(it has bare, good, stored, thin\)\n$/)
})

test('skill shows MODULE.md, the settings from the schema, and the examples of each endpoint', async () => {
  const modulesDir = await makeModules({ good: { code: DOCUMENTED, doc: FULL_DOC } })
  const { dir } = await serving({}, modulesDir)
  const r = await argus(['skill', 'good'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^- works with argus: \* \(this core is \d+\.\d+\.\d+\)$/m)
  assert.match(r.stdout, /^## Purpose\n\nTo say things\.$/m)
  assert.match(r.stdout, /^- `greeting`: `string`, default `"hello"`\. What to say\. Example: `"hi"`\.$/m)
  assert.match(r.stdout, /^- body \(JSON\): `\{ said: string \}`\n {2}- example: `\{"said":"hello"\}`$/m)
  assert.match(r.stdout, /^- answers 200: `\{ said: string \}`\n {2}- example: `\{"said":"hello"\}`$/m)
})

test('skill alone, without a server, gives the instructions and the modules on disk, and says how to get the endpoints', async () => {
  const dir = freshDir()
  writeConfig(dir, { listen: { port: 7711 }, stateDir: 'state', modulesDir: EXAMPLES })
  const r = await argus(['skill'], dir)
  assert.equal(r.code, 0, r.stderr)
  const { version } = readJson(path.join(import.meta.dirname, '..', 'cli', 'package.json')) as { version: string }
  assert.ok(
    r.stdout.startsWith(
      `# Argus: how to work with it (argus ${version})\n\nThe server of this config could not be asked (`,
    ),
    r.stdout.slice(0, 200),
  )
  // What Argus is, then the endpoints, then how to work with argus, then the modules.
  const order = [
    '## What Argus is',
    '## Endpoints',
    '## What argus does, and what it does not',
    '## Rules',
    '## Modules',
  ]
  const at = order.map((heading) => r.stdout.indexOf(`\n${heading}\n`))
  assert.ok(
    at.every((i, k) => i > 0 && (k === 0 || i > (at[k - 1] ?? 0))),
    JSON.stringify(at),
  )
  assert.match(
    r.stdout,
    /^Not known: the endpoints are the routes the core and its modules add when the server starts\./m,
  )
  assert.match(r.stdout, /^- \*\*hello\*\* 0\.2\.1, starts on the next start: /m)
  assert.doesNotMatch(r.stdout, /\{\{|<!-- endpoints -->/)
})

test('skill alone, with a server, lists every endpoint of the core and of each module first', async () => {
  const { dir } = await serving({}, EXAMPLES)
  const r = await argus(['skill'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^The Argus server \d+\.\d+\.\d+ answers at http:\/\/127\.0\.0\.1:\d+\. /m)
  assert.ok(r.stdout.indexOf('\n## Endpoints\n') < r.stdout.indexOf('\n## What argus does, and what it does not\n'))
  assert.match(r.stdout, /^- `GET \/core\/skill\/:module`: Everything about one module/m)
  assert.match(r.stdout, /^### hello 0\.2\.1 \(running\): /m)
  assert.match(r.stdout, /^- `GET \/api\/hello\/echo` \(WebSocket\): /m)
  assert.match(
    r.stdout,
    /^### notes 0\.2\.1 \(failed\): [^\n]*\n\n- not known: it failed before its code ran \(needs postgres, which is not enabled\)$/m,
  )
  assert.match(r.stdout, /^- \*\*notes\*\* 0\.2\.1, failed: /m)
})

test('skill all prints the overview and then every module in full', async () => {
  const { dir } = await serving({}, EXAMPLES)
  const r = await argus(['skill', 'all'], dir)
  assert.equal(r.code, 0, r.stderr)
  const titles = r.stdout.split('\n').filter((line) => line.startsWith('# '))
  assert.deepEqual(
    titles.map((t) => t.replace(/\(argus [^)]+\)/, '(argus)')),
    ['# Argus: how to work with it (argus)', '# hello 0.2.1', '# notes 0.2.1'],
  )
  assert.match(r.stdout, /^## Purpose$/m)
  const json = JSON.parse((await argus(['skill', 'all', '--json'], dir)).stdout) as { modules: { name: string }[] }
  assert.deepEqual(
    json.modules.map((m) => m.name),
    ['hello', 'notes'],
  )
})

test('the --skill option is gone: argus skill is the one place', async () => {
  const r = await argus(['--skill'], freshDir())
  assert.equal(r.code, 2)
  assert.match(r.stderr, /^argus: Unknown option '--skill'/)
})

test('version shows argus, the server when it answers, and Node; --version and -v are the same', async () => {
  const { version } = readJson(path.join(import.meta.dirname, '..', 'cli', 'package.json')) as { version: string }
  const { version: core } = readJson(path.join(import.meta.dirname, '..', 'package.json')) as { version: string }
  const { dir, port } = await serving()
  const r = await argus(['version'], dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(
    r.stdout,
    `argus    ${version}\nserver   Argus server ${core} at http://127.0.0.1:${String(port)}\nnode     ${process.versions.node}\n`,
  )
  for (const flag of ['--version', '-v']) {
    const json = await argus([flag, '--json'], dir)
    assert.equal(json.code, 0, json.stderr)
    assert.deepEqual(JSON.parse(json.stdout), {
      argus: version,
      server: { version: core, url: `http://127.0.0.1:${String(port)}` },
      node: process.versions.node,
    })
  }

  const alone = freshDir()
  writeConfig(alone, { listen: { port: 7711 }, stateDir: 'state' })
  const offline = await argus(['version'], alone)
  assert.equal(offline.code, 0, offline.stderr)
  assert.match(offline.stdout, /^server {3}not reached: no token in .*: no server has started with this config$/m)
})

test('check leaves out the modules the config disables, in a line; asked for one by name, it says what it could check', async () => {
  const dir = freshDir()
  const modulesDir = await makeModules({ on: {}, off: {} })
  writeConfig(dir, { stateDir: 'state', modulesDir, modules: { off: { enabled: false } } })
  const all = await argus(['check'], dir)
  assert.equal(all.code, 0, all.stderr)
  assert.match(all.stdout, /^checked 1 module\(s\) in /m)
  assert.doesNotMatch(all.stdout, /^. off /m)
  assert.match(all.stdout, /^○ not checked, disabled in the config: off$/m)
  assert.deepEqual(JSON.parse((await argus(['check', '--json'], dir)).stdout).skipped, ['off'])

  const one = await argus(['check', 'off'], dir)
  assert.equal(one.code, 0, one.stderr)
  assert.match(
    one.stdout,
    /^ {2}⚠ disabled in the config, so only its manifest was checked: argus enable off to check the rest$/m,
  )
})
