// `argus settings [<name> [on|off]]`: the settings of the argus command line itself, kept in the config file. Without a
// name it lists them; with a name, it shows one; with a value, it sets it. A setting at its default is left out of the
// file, as `enable` leaves out "enabled": true.
import { readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import { editConfig } from './configfile.ts'
import { CliError, paint, print, table, tilde } from './output.ts'

interface Setting {
  name: 'autoRestart'
  about: string
  default: boolean
}

const SETTINGS: readonly Setting[] = [
  {
    name: 'autoRestart',
    about: 'enable and disable restart the background server at once',
    default: false,
  },
]

const ON = new Set(['on', 'true', 'yes', '1'])
const OFF = new Set(['off', 'false', 'no', '0'])

const shown = (value: boolean) => (value ? paint('green', 'on') : paint('gray', 'off'))

function find(name: string): Setting {
  const setting = SETTINGS.find((s) => s.name === name)
  if (setting === undefined) {
    throw new CliError(`no setting "${name}" (there is ${SETTINGS.map((s) => s.name).join(', ')})`)
  }
  return setting
}

const valueOf = (config: Config, setting: Setting): boolean => config[setting.name]

export function settingsCommand(
  name: string | undefined,
  value: string | undefined,
  opts: { configPath: string | undefined },
): void {
  const { config, file } = readConfig({ path: opts.configPath })
  if (name === undefined) {
    const rows = SETTINGS.map((s) => [
      { text: s.name, format: 'bold' as const },
      { text: valueOf(config, s) ? 'on' : 'off' },
      { text: s.about, format: 'dim' as const },
    ])
    print(table(['SETTING', 'VALUE', ''], rows).join('\n'))
    print()
    print(paint('dim', 'change one: argus settings <name> on|off'))
    return
  }
  const setting = find(name)
  if (value === undefined) {
    print(`${setting.name}  ${shown(valueOf(config, setting))}`)
    return
  }
  const wanted = ON.has(value.toLowerCase()) ? true : OFF.has(value.toLowerCase()) ? false : null
  if (wanted === null) throw new CliError(`${setting.name} takes on or off, not "${value}"`)
  if (valueOf(config, setting) === wanted) {
    print(paint('dim', `○ ${setting.name} is already ${wanted ? 'on' : 'off'}`))
    return
  }
  const written = editConfig(opts.configPath, file, (raw) => {
    const rest = Object.entries(raw).filter(([key]) => key !== setting.name)
    return Object.fromEntries(wanted === setting.default ? rest : [...rest, [setting.name, wanted]])
  })
  print(`${paint('green', '✓')} ${setting.name} ${shown(wanted)} ${paint('dim', `in ${tilde(written.file)}`)}`)
}
