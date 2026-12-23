// `argus logs`: the log of the server `argus start` runs, <stateDir>/server.log. In a terminal each JSON line is shown
// as time, level, message and fields; piped, or with --json, the lines are passed through as the server wrote them.
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { readConfig } from '../../src/config.ts'
import { CliError, paint, print } from './output.ts'

// Here rather than in daemon.ts, which loads all that a start needs.
export const logFile = (stateDir: string): string => path.join(stateDir, 'server.log')

const FOLLOW_POLL_MS = 250
// How much of the log's end is read at a time while looking for the last lines.
const TAIL_BYTES = 64 * 1024
const NEWLINE = 0x0a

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
  let tail: Tail
  try {
    tail = lastLines(file, opts.lines)
  } catch {
    throw new CliError(`no log in ${config.stateDir}: argus start writes one; argus serve logs to its terminal`)
  }
  for (const line of tail.lines) print(show(line))
  if (opts.follow) await follow(file, tail.end, tail.ino, show)
}

interface Tail {
  lines: string[]
  end: number // where the last complete line ends: a line still being written starts there
  ino: number
}

// The last `count` complete lines of the file. Read from its end, only as far back as they go: a server that runs for
// weeks has a log of many megabytes.
function lastLines(file: string, count: number): Tail {
  const fd = fs.openSync(file, 'r')
  try {
    const { ino, size } = fs.fstatSync(fd)
    const chunks: Buffer[] = []
    let from = size // where what has been read starts
    let start: number | undefined // where the first line wanted starts
    let end = 0
    let newlines = 0
    while (from > 0 && start === undefined) {
      const chunk = readAt(fd, Math.max(0, from - TAIL_BYTES), from)
      from -= chunk.length
      chunks.push(chunk)
      for (let at = chunk.length - 1; at >= 0; at -= 1) {
        at = chunk.lastIndexOf(NEWLINE, at)
        if (at === -1) break
        newlines += 1
        if (newlines === 1) end = from + at + 1
        // The newline before the lines wanted; each of them ends with one of its own.
        if (newlines > count) {
          start = from + at + 1
          break
        }
      }
    }
    const text = Buffer.concat(chunks.toReversed())
      .subarray((start ?? 0) - from, end - from)
      .toString('utf8')
    return { lines: linesOf(text), end, ino }
  } finally {
    fs.closeSync(fd)
  }
}

// The bytes of an open file from one offset to another.
function readAt(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(to - from)
  fs.readSync(fd, buffer, 0, buffer.length, from)
  return buffer
}

// The lines of a text that is empty or ends with a newline.
const linesOf = (text: string): string[] => text.split('\n').slice(0, -1)

// Prints the lines added to the log until the process is stopped. A restart puts a new file in its place: then the
// new one is read from its start.
async function follow(file: string, from: number, fromIno: number, show: (line: string) => string): Promise<void> {
  let offset = from
  let ino = fromIno
  let partial: Buffer = Buffer.alloc(0) // the bytes of a line still being written: a character may be cut in two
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
      partial = Buffer.alloc(0)
    }
    if (stat.size === offset) continue
    const fd = fs.openSync(file, 'r')
    let added: Buffer
    try {
      added = Buffer.concat([partial, readAt(fd, offset, stat.size)])
    } finally {
      fs.closeSync(fd)
    }
    offset = stat.size
    const complete = added.lastIndexOf(NEWLINE) + 1
    partial = added.subarray(complete)
    for (const line of linesOf(added.toString('utf8', 0, complete))) print(show(line))
  }
}
