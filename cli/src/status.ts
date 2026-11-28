// `argus status`: what the running server runs (GET /core/status), and what in the config it does not run yet.
import { readConfig } from '../../src/config.ts'
import { connect, fetchStatus } from './client.ts'
import { liveDaemon } from './daemon.ts'
import { differences, restartNeeded } from './drift.ts'
import { field, moduleTable, paint, print, printJson, tilde } from './output.ts'
import { nameOf, needsOf, plan, printWarnings } from './plan.ts'

const storeState = (name: string, on: boolean) =>
  on ? `${paint('green', '●')} ${name} on` : `${paint('gray', '○')} ${name} ${paint('gray', 'off')}`

export async function statusCommand(opts: { configPath: string | undefined; json: boolean }): Promise<void> {
  const { config, file } = readConfig({ path: opts.configPath })
  const daemon = liveDaemon(config.stateDir)
  const { server, token, tokenFile } = connect(config, daemon?.port ?? null)
  const live = await fetchStatus(server, token, tokenFile)
  const { records, warnings } = await plan(config)
  printWarnings(warnings)
  const pending = differences(config, records, live).map((d) => d.text)

  if (opts.json) {
    const background = daemon === null ? null : { pid: daemon.pid, log: daemon.log, startedAt: daemon.startedAt }
    printJson({ server: server.origin, config: file, background, status: live, pending })
    return
  }

  print(field('server', `${paint('bold', server.origin)} ${paint('dim', `(Argus server ${live.version})`)}`))
  if (daemon !== null) {
    print(
      field(
        'process',
        `pid ${String(daemon.pid)}, started with argus start ${paint('dim', `(log ${tilde(daemon.log)})`)}`,
      ),
    )
  }
  print(field('config', file === null ? paint('dim', 'none: the defaults apply') : tilde(file)))
  print(field('stores', `${storeState('postgres', live.stores.postgres)}   ${storeState('redis', live.stores.redis)}`))
  print()
  if (live.modules.length === 0) print(paint('dim', 'no modules'))
  else {
    // The descriptions come from the modules folder: the server's status does not carry them.
    const described = new Map(records.map((r) => [r.name, r.description]))
    const modules = live.modules.map((m) => ({
      name: nameOf(m),
      version: m.version,
      state: m.state,
      needs: needsOf(m),
      error: m.error,
      description: described.get(m.name),
    }))
    print(moduleTable('STATE', modules))
  }
  print()
  if (pending.length === 0) {
    print(paint('green', '✓ the server runs the config as it is'))
    return
  }
  print(paint('yellow', '⚠ the config differs from what the server runs:'))
  for (const line of pending) print(`  • ${line}`)
  for (const line of restartNeeded(daemon === null ? 'other' : 'background')) print(line)
}
