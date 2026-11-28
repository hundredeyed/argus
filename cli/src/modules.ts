// `argus modules`: what the next start would run, from the modules folder and the config, without the server.
import { readConfig } from '../../src/config.ts'
import { liveDaemon } from './daemon.ts'
import { differences, quietStatus, restartNeeded } from './drift.ts'
import { field, moduleTable, paint, print, printJson, tilde } from './output.ts'
import { nameOf, needsOf, nextStart, plan, printWarnings } from './plan.ts'

export async function modulesCommand(opts: { configPath: string | undefined; json: boolean }): Promise<void> {
  const { config, file } = readConfig({ path: opts.configPath })
  const { records, warnings } = await plan(config)
  printWarnings(warnings)
  // When the server of this config answers, the modules it does not run as the config says are marked.
  const live = await quietStatus(config)
  const pending = live === null ? null : differences(config, records, live)
  const toRestart = new Set((pending ?? []).flatMap((d) => (d.module === undefined ? [] : [d.module])))
  const sourceOf = (name: string): string | null =>
    (Object.hasOwn(config.modules, name) ? config.modules[name]?.source : undefined) ?? null

  if (opts.json) {
    printJson({
      config: file,
      modulesDir: config.modulesDir,
      // null when no server answered; else what a restart would change (empty: the server runs this config).
      pending: pending?.map((d) => d.text) ?? null,
      modules: records.map((r) => ({
        name: r.name,
        folder: r.folder,
        version: r.version,
        description: r.description,
        nextStart: nextStart(r),
        needs: r.needs,
        ...(r.error !== undefined && { error: r.error }),
        restartNeeded: toRestart.has(r.name),
        // Where argus install took it from; null for a module put in the modules folder some other way.
        source: sourceOf(r.name),
      })),
    })
    return
  }

  print(field('config', file === null ? paint('dim', 'none: the defaults apply') : tilde(file)))
  print(field('modules', tilde(config.modulesDir)))
  print()
  if (records.length === 0) {
    print(paint('dim', 'no modules'))
    return
  }
  const modules = records.map((r) => ({
    name: nameOf(r),
    version: r.version,
    state: nextStart(r),
    needs: needsOf(r),
    error: r.error,
    restart: toRestart.has(r.name),
    source: sourceOf(r.name) ?? undefined,
    description: r.description,
  }))
  print(moduleTable('NEXT START', modules))
  print()
  if (pending !== null && pending.length > 0) {
    print(paint('yellow', '⚠ the running server does not run this config yet:'))
    for (const d of pending) print(`  • ${d.text}`)
    for (const line of restartNeeded(liveDaemon(config.stateDir) === null ? 'other' : 'background')) print(line)
    print()
  }
  print(paint('dim', 'turn a module off or on: argus disable <module> · argus enable <module>'))
  print(paint('dim', 'add one from its repository: argus install <owner/repo> · update them: argus update'))
}
