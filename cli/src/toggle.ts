// `argus enable <module>` and `argus disable <module>`: the module's "enabled" in the config file. The server reads the
// config only when it starts, so the change takes a restart; the command says what the next start will do differently.
import { readConfig } from '../../src/config.ts'
import type { ModuleRecord } from '../../src/resolve.ts'
import { editConfig, isObject } from './configfile.ts'
import type { Obj } from './configfile.ts'
import { applyToServer } from './drift.ts'
import { CliError, looks, paint, print, tilde } from './output.ts'
import { nextStart, plan, printWarnings } from './plan.ts'

export async function toggleCommand(
  name: string,
  enable: boolean,
  opts: { configPath: string | undefined },
): Promise<void> {
  // The config is checked as the server checks it: a file the server would refuse is not edited.
  const { config, file } = readConfig({ path: opts.configPath })
  const before = await plan(config)
  printWarnings(before.warnings)
  if (!before.records.some((r) => r.claimed && r.name === name)) {
    const known = before.records.filter((r) => r.claimed).map((r) => r.name)
    const list = known.length === 0 ? 'it has none' : `it has ${known.join(', ')}`
    throw new CliError(`no module named "${name}" in ${config.modulesDir} (${list})`)
  }

  const verb = enable ? 'enabled' : 'disabled'
  const entry = Object.hasOwn(config.modules, name) ? config.modules[name] : undefined
  if ((entry?.enabled ?? true) === enable) {
    print(
      paint(
        'dim',
        `○ ${name} is already ${verb} in ${file === null ? 'the defaults (there is no config file)' : tilde(file)}`,
      ),
    )
    return
  }

  const written = editConfig(opts.configPath, file, (raw) => withEnabled(raw, name, enable))
  const after = await plan(written.config)

  print(`${paint('green', '✓')} ${verb} ${paint('bold', name)} in ${tilde(written.file)}`)
  const changes = changed(before.records, after.records)
  if (changes.length > 0) {
    print()
    print(paint('dim', 'on the next start:'))
    for (const line of changes) print(`  ${line}`)
  }
  print()
  await applyToServer(written.config, opts.configPath)
}

// The config with the module's "enabled" set, its keys in their order. Enabled is the default, so enabling removes the
// key, and the module's entry too when nothing else is left in it. Object.fromEntries makes plain own properties, so
// no name can reach a prototype.
function withEnabled(raw: Obj, name: string, enable: boolean): Obj {
  const modules = isObject(raw.modules) ? Object.entries(raw.modules) : []
  const current = modules.find(([key]) => key === name)?.[1]
  const rest = Object.entries(isObject(current) ? current : {}).filter(([key]) => key !== 'enabled')
  const entry = Object.fromEntries(enable ? rest : [...rest, ['enabled', false]])
  const listed: [string, unknown][] = current !== undefined ? modules : [...modules, [name, entry]]
  const updated = listed
    .map(([key, value]): [string, unknown] => [key, key === name ? entry : value])
    .filter(([key]) => key !== name || Object.keys(entry).length > 0)
  return { ...raw, modules: Object.fromEntries(updated) }
}

const recordKey = (r: ModuleRecord) => `${r.name}\n${r.folder}`

// The modules whose next start the change turned around.
function changed(before: ModuleRecord[], after: ModuleRecord[]): string[] {
  const was = new Map(before.map((r) => [recordKey(r), r]))
  const lines: string[] = []
  for (const r of after) {
    const old = was.get(recordKey(r))
    if (old === undefined || (nextStart(old) === nextStart(r) && old.error === r.error)) continue
    const from = nextStart(old)
    const to = nextStart(r)
    const why = r.error === undefined ? '' : ` ${paint('dim', `(${r.error})`)}`
    lines.push(`${r.name}: ${paint(looks(from).format, from)} → ${paint(looks(to).format, to)}${why}`)
  }
  return lines
}
