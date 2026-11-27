// What the running server runs against what the config says, and what applies a change: the server reads its config
// only when it starts.
import fs from 'node:fs'
import path from 'node:path'

import type { Config } from '../../src/config.ts'
import type { ModuleRecord } from '../../src/resolve.ts'
import type { StatusAnswer } from '../../src/schemas.ts'
import { readOrCreateToken } from '../../src/token.ts'
import { fetchStatus, serverUrl } from './client.ts'
import { liveDaemon, restartDaemon } from './daemon.ts'
import { CliError, paint, print } from './output.ts'

// One thing a restart would change; `module` names the module it is about, when it is about one.
export interface Difference {
  text: string
  module?: string
}

const word = (on: boolean) => (on ? 'enabled' : 'disabled')

// What the next start would change: stores switched, modules enabled or disabled, module folders added or removed.
// A module that failed while starting is not a difference: the next start may fail it again.
export function differences(config: Config, planned: ModuleRecord[], live: StatusAnswer): Difference[] {
  const found: Difference[] = []
  for (const store of ['postgres', 'redis'] as const) {
    const wanted = config[store].enabled
    if (wanted !== live.stores[store]) {
      found.push({ text: `${store}: ${word(wanted)} in the config, ${word(live.stores[store])} on the server` })
    }
  }
  const running = new Map(live.modules.map((m) => [m.name, m]))
  for (const r of planned) {
    const m = running.get(r.name)
    if (m === undefined) {
      found.push({ module: r.name, text: `${r.name}: in the modules folder, not known to the server` })
      continue
    }
    const disabled = r.state === 'disabled'
    if (disabled && m.state !== 'disabled') {
      found.push({ module: r.name, text: `${r.name}: disabled in the config, ${m.state} on the server` })
    }
    if (!disabled && m.state === 'disabled') {
      found.push({ module: r.name, text: `${r.name}: enabled in the config, disabled on the server` })
    }
  }
  const onDisk = new Set(planned.map((r) => r.name))
  for (const m of live.modules) {
    if (!onDisk.has(m.name)) {
      found.push({ module: m.name, text: `${m.name}: on the server, no longer in the modules folder` })
    }
  }
  return found
}

// The status of the server of this config when one answers, else null; it never makes a token.
export async function quietStatus(config: Config): Promise<StatusAnswer | null> {
  if (!fs.existsSync(path.join(config.stateDir, 'token'))) return null
  const daemon = liveDaemon(config.stateDir)
  try {
    const { token, file } = readOrCreateToken(config.stateDir)
    return await fetchStatus(serverUrl(config, daemon?.port ?? null), token, file)
  } catch (err) {
    if (err instanceof CliError) return null
    throw err
  }
}

// How the server of this config runs: started by argus start, some other way (argus serve, node src/main.ts), or not.
export type Running = 'background' | 'other' | 'none'

async function howItRuns(config: Config): Promise<Running> {
  if (liveDaemon(config.stateDir) !== null) return 'background'
  return (await quietStatus(config)) === null ? 'none' : 'other'
}

// The lines that say a restart is needed, and how to do it.
export function restartNeeded(running: Running): string[] {
  if (running === 'background') {
    return [
      paint(['yellow', 'bold'], '↻ restart needed to apply it: argus restart'),
      paint('dim', '  or let enable and disable do it: argus settings autoRestart on'),
    ]
  }
  if (running === 'other') {
    return [
      paint(['yellow', 'bold'], '↻ restart needed to apply it:'),
      paint('yellow', '  the server was not started with argus start: stop it, then start it again'),
    ]
  }
  return [paint('dim', '○ the server is not running: the change applies when it starts')]
}

// After a change to the config: with autoRestart on, a background server is restarted at once; otherwise the command
// says what applies the change.
export async function applyToServer(config: Config, configPath: string | undefined): Promise<void> {
  const running = await howItRuns(config)
  if (running === 'background' && config.autoRestart) {
    print(paint('dim', 'autoRestart is on: restarting the background server'))
    await restartDaemon(config, configPath)
    return
  }
  for (const line of restartNeeded(running)) print(line)
}
