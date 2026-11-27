// `argus logs`: the log of the server `argus start` runs, <stateDir>/server.log. In a terminal each JSON line is shown
// as time, level, message and fields; piped, or with --json, the lines are passed through as the server wrote them.
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

import { readConfig } from '../../src/config.ts'
import { logFile } from './daemon.ts'
import { CliError, paint, print } from './output.ts'

const FOLLOW_POLL_MS = 250

// Pino's levels.
const LEVELS = new Map<number, { name: string; format: Parameters<typeof paint>[0] }>([
  [10, { name: 'TRACE', format: 'gray' }],
  [20, { name: 'DEBUG', format: 'gray' }],
  [30, { name: 'INFO', format: 'green' }],
  [40, { name: 'WARN', format: 'yellow' }],
  [50, { name: 'ERROR', format: 'red' }],
  [60, { name: 'FATAL', format: ['red', 'bold'] }],
])

function pretty(line: string): string {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return line // the server's own lines that are not the log: a refused start, a stack
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return line
  const fields = new Map<string, unknown>(Object.entries(entry))
  const time = fields.get('time')
  const level = fields.get('level')
  const msg = fields.get('msg')
  for (const key of ['time', 'level', 'msg', 'pid', 'hostname']) fields.delete(key)
  const when = typeof time === 'number' ? new Date(time).toISOString().slice(11, 23) : ''
  const looks = typeof level === 'number' ? LEVELS.get(level) : undefined
  const label = paint(looks?.format ?? 'reset', (looks?.name ?? String(level)).padEnd(5))
  const rest = fields.size === 0 ? '' : ` ${paint('dim', JSON.stringify(Object.fromEntries(fields)))}`
  return `${paint('dim', when)} ${label} ${typeof msg === 'string' ? msg : ''}${rest}`
}

export async function logsCommand(opts: {
  configPath: string | undefined
  json: boolean
  follow: boolean
  lines: number
}): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  const file = logFile(config.stateDir)
  const show = opts.json || !process.stdout.isTTY ? (line: string) => line : pretty
  let text: string
  let ino: number
  try {
    ino = fs.statSync(file).ino
    text = fs.readFileSync(file, 'utf8')
  } catch {
    throw new CliError(`no log in ${config.stateDir}: argus start writes one; argus serve logs to its terminal`)
  }
  const lines = text.split('\n')
  const partial = lines.pop() ?? '' // a line still being written
  for (const line of lines.slice(-opts.lines)) print(show(line))
  if (opts.follow) await follow(file, Buffer.byteLength(text) - Buffer.byteLength(partial), ino, show)
}

// Prints the lines added to the log until the process is stopped. A restart puts a new file in its place: then the
// new one is read from its start.
async function follow(file: string, from: number, fromIno: number, show: (line: string) => string): Promise<void> {
  let offset = from
  let ino = fromIno
  let partial = ''
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a poll: each turn waits for the one before
    await delay(FOLLOW_POLL_MS)
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch {
      continue // between a restart's rename and its new file
    }
    if (stat.ino !== ino || stat.size < offset) {
      ino = stat.ino
      offset = 0
      partial = ''
    }
    if (stat.size === offset) continue
    const buffer = Buffer.alloc(stat.size - offset)
    const fd = fs.openSync(file, 'r')
    try {
      fs.readSync(fd, buffer, 0, buffer.length, offset)
    } finally {
      fs.closeSync(fd)
    }
    offset = stat.size
    const lines = (partial + buffer.toString('utf8')).split('\n')
    partial = lines.pop() ?? ''
    for (const line of lines) print(show(line))
  }
}
