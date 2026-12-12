// The server updating itself: what GET /core/updates answers and POST /core/update does. The work is argus update's
// (cli/src/install.ts), run as a process beside the server: a check is `argus update --dry-run --json`, an update
// `argus update --json`, after which the server restarts itself to run what moved. Nothing checks on a timer: a check
// runs when a client asks and the last one is older than a minute, so a server nobody watches asks no repository.
import fs from 'node:fs'
import path from 'node:path'

import type { FastifyBaseLogger } from 'fastify'

import { messageOf } from './errors.ts'
import { LastUpdate, UpdateReport } from './schemas.ts'
import type { LastUpdateAnswer, UpdateReportAnswer, UpdatesAnswer } from './schemas.ts'
import { validator } from './validate.ts'

/** What a served process can do to itself; `serve` gives it, a server that is only built has none. */
export interface Self {
  /** Runs `argus update --json` with these arguments for this server's config; what it printed, however it ended. */
  update(args: string[]): Promise<{ stdout: string; stderr: string }>
  /** Stops the server and starts it again in the same process, with the code and the config as they are now. */
  restart(): void
}

export interface Updater {
  /** What is known now. Starts a check when the last one is old, or `refresh` asks for one. */
  state(refresh: boolean): UpdatesAnswer
  /** Starts an update; false when one runs already. */
  start(): boolean
  /** Whether an update runs: nothing else should restart the server meanwhile. */
  busy(): boolean
}

// How old a check may be before a client's ask starts another.
const CHECK_MAX_AGE_MS = 60_000

const problemInReport = validator(UpdateReport, 'update')
const problemInLast = validator(LastUpdate, 'update')

// Colours, should the environment force them on a pipe.
// oxlint-disable-next-line no-control-regex -- the escape character is what is matched
const ANSI = /\u001B\[[0-9;]*m/g

// Why argus refused, from what it wrote to stderr: its own line (`argus: ...`), else the last line there is.
function reasonIn(stderr: string): string {
  const lines = stderr
    .replaceAll(ANSI, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const own = lines.findLast((line) => line.startsWith('argus: '))
  return own?.slice('argus: '.length) ?? lines.at(-1) ?? 'argus update printed nothing'
}

function readLast(file: string): LastUpdateAnswer | null {
  let value: unknown
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  // The check is the proof: the value fits the schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return problemInLast(value) === null ? (value as LastUpdateAnswer) : null
}

function movedIn(report: UpdateReportAnswer): LastUpdateAnswer['moved'] {
  const moved: LastUpdateAnswer['moved'] = []
  const { core } = report
  if (core?.result === 'update') {
    moved.push({
      core: true,
      name: 'argus',
      from: `${core.now} ${core.commit}`,
      to: `${core.latest} ${core.latestCommit}`,
    })
  }
  for (const m of report.modules) {
    if (m.result === 'update') moved.push({ core: false, name: m.name, from: m.now, to: m.to ?? m.latest })
  }
  return moved
}

export function updater(self: Self, stateDir: string, log: FastifyBaseLogger): Updater {
  const file = path.join(stateDir, 'update.json')
  let report: UpdateReportAnswer | null = null
  let checkedAt: number | null = null
  let error: string | null = null
  let checking = false
  let updating = false
  // The check that runs, or the last one: an update waits for it, since both fetch into the same repositories.
  let checked: Promise<void> = Promise.resolve()
  let last = readLast(file)

  const run = async (args: string[]): Promise<UpdateReportAnswer> => {
    const { stdout, stderr } = await self.update(args)
    let value: unknown
    try {
      value = JSON.parse(stdout)
    } catch {
      throw new Error(reasonIn(stderr))
    }
    const problem = problemInReport(value)
    if (problem !== null) throw new Error(`argus update answered something else: ${problem}`)
    // The check above is the proof: the value fits the schema.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return value as UpdateReportAnswer
  }

  const check = async (): Promise<void> => {
    checking = true
    try {
      report = await run(['--dry-run'])
      error = null
    } catch (err) {
      error = messageOf(err)
      log.warn({ reason: error }, 'the check for updates failed')
    }
    checkedAt = Date.now()
    checking = false
  }

  const update = async (): Promise<void> => {
    updating = true
    await checked
    log.info('update started')
    let done: LastUpdateAnswer
    try {
      const applied = await run([])
      done = {
        at: new Date().toISOString(),
        ok: true,
        error: null,
        moved: movedIn(applied),
        restarted: applied.changed,
      }
    } catch (err) {
      done = { at: new Date().toISOString(), ok: false, error: messageOf(err), moved: [], restarted: false }
    }
    last = done
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, `${JSON.stringify(done)}\n`, { mode: 0o600 })
    } catch (err) {
      log.warn({ err, file }, 'the result of the update was not kept')
    }
    if (done.restarted) {
      // Still updating as far as a client can tell, until the process that answers is the new one.
      log.info({ moved: done.moved }, 'updated: restarting')
      self.restart()
      return
    }
    if (done.ok) log.info('update done: nothing to move')
    else log.warn({ reason: done.error }, 'update failed: nothing was changed')
    // What the last check found may no longer hold: the next ask checks again.
    checkedAt = null
    updating = false
  }

  return {
    state(refresh) {
      const old = checkedAt === null || Date.now() - checkedAt > CHECK_MAX_AGE_MS
      if (!checking && !updating && (refresh || old)) checked = check()
      return {
        checkedAt: checkedAt === null ? null : new Date(checkedAt).toISOString(),
        checking,
        updating,
        available: report?.changed ?? false,
        core: report?.core ?? null,
        modules: report?.modules ?? [],
        error,
        last,
      }
    },
    start() {
      if (updating) return false
      void update()
      return true
    },
    busy: () => updating,
  }
}
