// Changing the config file: written beside itself, checked as the server will read it, then put in its place.
import fs from 'node:fs'
import path from 'node:path'

import { configLocation, readConfig } from '../../src/config.ts'
import type { Config } from '../../src/config.ts'
import { CliError } from './output.ts'

export type Obj = Record<string, unknown>

export function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Applies `change` to the config file as written (the defaults readConfig fills in stay out of it) and returns the
// file and the config the server will read from it. `file` is the one readConfig read, null when there was none.
export function editConfig(
  configPath: string | undefined,
  file: string | null,
  change: (raw: Obj) => Obj,
): { file: string; config: Config } {
  const target = file ?? configLocation({ path: configPath }).file
  if (target === null) {
    throw new CliError('there is no config file to write: pass --config, or set ARGUS_CONFIG, XDG_CONFIG_HOME or HOME')
  }
  const raw = file === null ? {} : readObject(file)
  return { file: target, config: writeConfig(target, change(raw)) }
}

function readObject(file: string): Obj {
  // readConfig has just read and checked this file, so it holds a JSON object.
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isObject(value)) throw new CliError(`${file} must contain a JSON object`)
  return value
}

// Writes the config beside the file, checks it as the server would, then puts it in the file's place (through a
// symlink, in the file it points to). The file keeps its mode. Returns the config as the server will read it.
function writeConfig(file: string, value: Obj): Config {
  const real = fs.existsSync(file) ? fs.realpathSync(file) : file
  const temp = path.join(path.dirname(real), `.${path.basename(real)}.${String(process.pid)}.tmp`)
  const mode = fs.existsSync(real) ? fs.statSync(real).mode & 0o7777 : undefined
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', ...(mode !== undefined && { mode }) })
    // Read from the same folder, so relative paths in it mean what they will mean in the file.
    const { config } = readConfig({ path: temp })
    fs.renameSync(temp, real)
    return config
  } finally {
    fs.rmSync(temp, { force: true })
  }
}
