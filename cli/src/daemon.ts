// The server in the background: `argus start`, `argus stop`, `argus restart`. `start` runs `argus serve` as a process
// of its own session (so closing the terminal or a Ctrl-C in it does not reach the server), with its log in
// <stateDir>/server.log, and waits until the server listens or fails. <stateDir>/server.pid names the process, so
// `stop` and `status` find it; a pid is trusted only while that process is still `argus serve` from this argus.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import { codeOf } from '../../src/errors.ts'
import { readOrCreateToken } from '../../src/token.ts'
import { fetchStatus, serverUrl } from './client.ts'
import { CliError, field, moduleTable, paint, print, tilde } from './output.ts'
import { nameOf, needsOf, plan } from './plan.ts'

const MAIN = path.join(import.meta.dirname, 'main.ts')
// The longest `start` waits for the server to listen: the stores are probed and every module starts first.
const START_TIMEOUT_MS = 60_000
// What `stop` allows beyond shutdownTimeoutMs, after which the server ends itself.
const STOP_MARGIN_MS = 2000
const POLL_MS = 100

export interface Daemon {
  pid: number
  host: string
  port: number | null // null until the server listens
  log: string
  startedAt: string
}

export const logFile = (stateDir: string): string => path.join(stateDir, 'server.log')
const pidFile = (stateDir: string): string => path.join(stateDir, 'server.pid')

function readDaemon(stateDir: string): Daemon | null {
  let value: unknown
  try {
    value = JSON.parse(fs.readFileSync(pidFile(stateDir), 'utf8'))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const pid = 'pid' in value ? value.pid : undefined
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
  return {
    pid,
    host: 'host' in value && typeof value.host === 'string' ? value.host : '127.0.0.1',
    port: 'port' in value && typeof value.port === 'number' ? value.port : null,
    // The log is where it is now, not where it was at the start: the state folder may have moved since.
    log: logFile(stateDir),
    startedAt: 'startedAt' in value && typeof value.startedAt === 'string' ? value.startedAt : '',
  }
}

function writeDaemon(stateDir: string, daemon: Daemon): void {
  fs.writeFileSync(pidFile(stateDir), `${JSON.stringify(daemon)}\n`, { mode: 0o600 })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return codeOf(err) === 'EPERM' // it exists, as another user's process
  }
}

// True while the process is `argus serve` run by this argus: a pid left in a stale file may since name another one.
function isOurs(pid: number): boolean {
  let command: string
  try {
    command = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  } catch {
    return false
  }
  return command.includes(MAIN) && / serve( |$)/m.test(command)
}

// The background server of this state folder, while it runs; a pid file that names no such process is ignored.
export function liveDaemon(stateDir: string): Daemon | null {
  const daemon = readDaemon(stateDir)
  return daemon !== null && alive(daemon.pid) && isOurs(daemon.pid) ? daemon : null
}

// liveDaemon, removing a pid file that is stale.
function runningDaemon(stateDir: string): Daemon | null {
  const daemon = liveDaemon(stateDir)
  if (daemon === null) fs.rmSync(pidFile(stateDir), { force: true })
  return daemon
}

const urlOf = (daemon: Daemon) => (daemon.port === null ? '' : ` at ${daemon.host}:${String(daemon.port)}`)

// The `listening` line of the log, once it is there.
function listeningPort(log: string): number | null {
  let text: string
  try {
    text = fs.readFileSync(log, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"listening"')) continue
    try {
      const entry: unknown = JSON.parse(line)
      if (typeof entry === 'object' && entry !== null && 'msg' in entry && entry.msg === 'listening') {
        return 'port' in entry && typeof entry.port === 'number' ? entry.port : null
      }
    } catch {
      // a line cut short, or not JSON: not the one
    }
  }
  return null
}

// Why a server that exited before listening did not start: its own refusal (`argus: ...`), else the end of its log.
function whyItFailed(log: string, code: number | null): string {
  let lines: string[] = []
  try {
    lines = fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
  } catch {
    // no log: the reason is all there is
  }
  const refusals = lines.filter((line) => line.startsWith('argus: ')).map((line) => line.slice('argus: '.length))
  if (refusals.length > 0) return refusals.join('; ')
  const tail = lines.slice(-5).join('\n  ')
  return `the server exited with code ${String(code)} before it listened; its log, ${log}, ends with:\n  ${tail}`
}

// Starts `argus serve` in the background and resolves once it listens.
async function startDaemon(config: Config, configPath: string | undefined): Promise<Daemon> {
  // The folder and the token, as the server would make them; done here, so their errors are this command's.
  readOrCreateToken(config.stateDir)
  const current = runningDaemon(config.stateDir)
  if (current !== null) {
    throw new CliError(
      `a server is already running for this config (pid ${String(current.pid)}${urlOf(current)}): argus stop, or argus restart`,
    )
  }

  // One log per start, the one before kept beside it.
  const log = logFile(config.stateDir)
  if (fs.existsSync(log)) fs.renameSync(log, `${log}.1`)
  const out = fs.openSync(log, 'a', 0o600)
  // The same working folder and environment, so `serve` finds the same config.
  const args = [MAIN, 'serve', ...(configPath === undefined ? [] : ['--config', path.resolve(configPath)])]
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', out, out], env: process.env })
  fs.closeSync(out)
  const exit: { code?: number | null; error?: Error } = {}
  child.on('exit', (code) => {
    exit.code = code
  })
  child.on('error', (err) => {
    exit.error = err
  })
  const { pid } = child
  if (pid === undefined) {
    await delay(0) // the spawn error arrives on the next turn
    throw new CliError(`cannot start the server process: ${exit.error?.message ?? 'no pid'}`)
  }
  const daemon: Daemon = { pid, host: config.listen.host, port: null, log, startedAt: new Date().toISOString() }
  writeDaemon(config.stateDir, daemon)

  const deadline = Date.now() + START_TIMEOUT_MS
  for (;;) {
    const port = listeningPort(log)
    if (port !== null) {
      child.unref()
      const started = { ...daemon, port }
      writeDaemon(config.stateDir, started)
      return started
    }
    if (exit.code !== undefined) {
      fs.rmSync(pidFile(config.stateDir), { force: true })
      throw new CliError(whyItFailed(log, exit.code))
    }
    if (Date.now() > deadline) {
      child.unref()
      throw new CliError(
        `the server (pid ${String(pid)}) has not listened after ${String(START_TIMEOUT_MS / 1000)} s; it may still be starting: argus logs`,
      )
    }
    // oxlint-disable-next-line no-await-in-loop -- a poll: each turn waits for the one before
    await delay(POLL_MS)
  }
}

// Stops the background server with SIGTERM and waits for it to exit; null when none runs.
async function stopDaemon(config: Config): Promise<Daemon | null> {
  const daemon = runningDaemon(config.stateDir)
  if (daemon === null) return null
  try {
    process.kill(daemon.pid, 'SIGTERM')
  } catch (err) {
    if (codeOf(err) !== 'ESRCH') throw err
  }
  const deadline = Date.now() + config.shutdownTimeoutMs + STOP_MARGIN_MS
  while (alive(daemon.pid)) {
    if (Date.now() > deadline) {
      throw new CliError(
        `the server (pid ${String(daemon.pid)}) has not stopped; its log: ${daemon.log}; to end it at once: kill -9 ${String(daemon.pid)}`,
      )
    }
    // oxlint-disable-next-line no-await-in-loop -- a poll: each turn waits for the one before
    await delay(POLL_MS)
  }
  fs.rmSync(pidFile(config.stateDir), { force: true })
  return daemon
}

// What `start` and `restart` print once the server listens: where it is, its log, and its modules.
async function printStarted(config: Config, daemon: Daemon, verb: string): Promise<void> {
  const server = serverUrl(config, daemon.port)
  print(`${paint('green', '✓')} ${verb} the server in the background ${paint('dim', `(pid ${String(daemon.pid)})`)}`)
  print(field('server', paint('bold', server.origin)))
  print(field('log', tilde(daemon.log)))
  const { token, file } = readOrCreateToken(config.stateDir)
  try {
    const live = await fetchStatus(server, token, file)
    const described = new Map((await plan(config)).records.map((r) => [r.name, r.description]))
    const modules = live.modules.map((m) => ({
      name: nameOf(m),
      version: m.version,
      state: m.state,
      needs: needsOf(m),
      error: m.error,
      description: described.get(m.name),
    }))
    print()
    print(modules.length === 0 ? paint('dim', 'no modules') : moduleTable('STATE', modules))
  } catch (err) {
    // It listens; the table is a courtesy.
    if (!(err instanceof CliError)) throw err
    print(paint('yellow', `⚠ ${err.message}`))
  }
  print()
  print(paint('dim', 'stop it: argus stop · its log: argus logs -f'))
}

export async function startCommand(opts: { configPath: string | undefined }): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  await printStarted(config, await startDaemon(config, opts.configPath), 'started')
}

export async function stopCommand(opts: { configPath: string | undefined }): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  const stopped = await stopDaemon(config)
  if (stopped === null) {
    print(paint('dim', '○ no server started with argus start is running for this config'))
    return
  }
  print(`${paint('green', '✓')} stopped the server ${paint('dim', `(pid ${String(stopped.pid)})`)}`)
}

// Stops the background server, if one runs, and starts it again with the config as it is now.
export async function restartDaemon(config: Config, configPath: string | undefined): Promise<void> {
  const stopped = await stopDaemon(config)
  if (stopped !== null) print(paint('dim', `stopped pid ${String(stopped.pid)}`))
  await printStarted(config, await startDaemon(config, configPath), stopped === null ? 'started' : 'restarted')
}

export async function restartCommand(opts: { configPath: string | undefined }): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  await restartDaemon(config, opts.configPath)
}
