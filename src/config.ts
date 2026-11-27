import fs from 'node:fs'
import path from 'node:path'

import { Type, type Static } from '@fastify/type-provider-typebox'

import { StartError, codeOf, messageOf } from './errors.ts'
import { validator } from './validate.ts'

const Store = (url: string) =>
  Type.Object(
    { enabled: Type.Boolean({ default: false }), url: Type.String({ default: url }) },
    { additionalProperties: false, default: {} },
  )

// The config file. One definition gives the checks, the defaults and the type; a key it does not list is refused.
const ConfigFile = Type.Object(
  {
    listen: Type.Object(
      {
        host: Type.String({ default: '127.0.0.1' }),
        port: Type.Integer({ minimum: 0, maximum: 65535, default: 7700 }),
      },
      { additionalProperties: false, default: {} },
    ),
    // Relative paths are taken from the config file's folder. Without stateDir, the state folder comes from the
    // environment (XDG_STATE_HOME, else HOME); without modulesDir, it is the modules folder beside the core.
    stateDir: Type.Optional(Type.String()),
    modulesDir: Type.Optional(Type.String()),
    moduleTimeoutMs: Type.Integer({ minimum: 1, default: 10000 }),
    // Read by the argus command line, not the server: enable and disable restart the background server at once.
    autoRestart: Type.Boolean({ default: false }),
    shutdownTimeoutMs: Type.Integer({ minimum: 1, default: 10000 }),
    postgres: Store('postgres://argus:argus@127.0.0.1:55432/argus'),
    redis: Store('redis://127.0.0.1:56379'),
    modules: Type.Record(
      Type.String(),
      Type.Object(
        {
          enabled: Type.Boolean({ default: true }),
          settings: Type.Record(Type.String(), Type.Unknown(), { default: {} }),
          // Read by the argus command line, not the server: the git repository the module was installed from, and
          // the versions it may have (argus install, argus update), such as "hundredeyed/argus-journal@^0.1".
          source: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
        },
        { additionalProperties: false },
      ),
      // additionalProperties: the pattern a record is written with does not match a key that holds a line break.
      { default: {}, additionalProperties: false },
    ),
  },
  { additionalProperties: false },
)

// The config as the server uses it: every key present, the two folders as absolute paths.
export type Config = Static<typeof ConfigFile> & { stateDir: string; modulesDir: string }

// The modules folder beside the core, the default modulesDir: modules live with the core whatever folder the config
// is in, and there they find the packages the core installs.
export const CORE_MODULES_DIR = path.resolve(import.meta.dirname, '..', 'modules')

// What a new default config file starts as.
const EXAMPLE_CONFIG = path.resolve(import.meta.dirname, '..', 'argus.config.example.json')

const problemIn = validator(ConfigFile)

export interface ConfigOptions {
  path?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export function loadConfig(opts: ConfigOptions = {}): Config {
  return readConfig(opts).config
}

// Where the config is looked for: the file named by the option or ARGUS_CONFIG (a relative path from the working
// folder), else the default, config.json in $XDG_CONFIG_HOME/argus or ~/.config/argus; the working folder plays no
// part in the default. `named` is false for the default, whose absence means the defaults rather than an error. file
// is null when nothing is named and the environment has neither XDG_CONFIG_HOME nor HOME.
export function configLocation(opts: ConfigOptions = {}): { file: string | null; named: boolean } {
  const cwd = opts.cwd ?? process.cwd()
  const env = opts.env ?? process.env
  // An empty ARGUS_CONFIG names no file.
  const named = opts.path ?? (env.ARGUS_CONFIG === '' ? undefined : env.ARGUS_CONFIG)
  if (named !== undefined) return { file: path.resolve(cwd, named), named: true }
  // XDG: a relative XDG_CONFIG_HOME is ignored.
  const xdg = env.XDG_CONFIG_HOME
  const home = xdg !== undefined && path.isAbsolute(xdg) ? xdg : env.HOME ? path.join(env.HOME, '.config') : null
  return { file: home === null ? null : path.join(home, 'argus', 'config.json'), named: false }
}

// The default state folder is <state home>/argus-server; before the project was named Argus it was
// <state home>/argusjs. Not <state home>/argus: another program uses that one, with a token of its own.
const STATE_FOLDER = 'argus-server'
const LEGACY_STATE_FOLDER = 'argusjs'

// $XDG_STATE_HOME, else ~/.local/state; null when the environment has neither.
function stateHome(env: NodeJS.ProcessEnv): string | null {
  if (env.XDG_STATE_HOME) return env.XDG_STATE_HOME
  return env.HOME ? path.join(env.HOME, '.local/state') : null
}

// Moves the state folder of the old name to the new one, once: the token, and a background server's pid file and log,
// stay where argus looks for them. Nothing happens when the new folder is there or the old one is not.
export function moveLegacyState(opts: ConfigOptions = {}): void {
  const home = stateHome(opts.env ?? process.env)
  if (home === null) return
  const legacy = path.join(home, LEGACY_STATE_FOLDER)
  const current = path.join(home, STATE_FOLDER)
  if (fs.existsSync(current) || !fs.existsSync(legacy)) return
  try {
    fs.renameSync(legacy, current)
  } catch (err) {
    throw new StartError(`cannot move the state folder ${legacy} to ${current}: ${messageOf(err)}`)
  }
}

// What every start and every argus command does first: the default config made when there is none, and the state
// folder moved from its old name. Returns what ensureDefaultConfig returns.
export function prepareDefaults(opts: ConfigOptions = {}): { file: string; created: boolean } | null {
  moveLegacyState(opts)
  return ensureDefaultConfig(opts)
}

// Makes the default config file from argus.config.example.json when there is none: its folder with mode 0700, the
// file with 0600 (it may hold a store's password). What is there is never replaced. Returns the file and whether it
// was made now; null when a file is named (--config, ARGUS_CONFIG) or there is no default location.
export function ensureDefaultConfig(opts: ConfigOptions = {}): { file: string; created: boolean } | null {
  const { file, named } = configLocation(opts)
  if (named || file === null) return null
  const dir = path.dirname(file)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (err) {
    throw new StartError(`cannot create config folder ${dir}: ${messageOf(err)}`)
  }
  try {
    // 'wx' refuses a file that exists, so one is never overwritten, also when two starts race.
    fs.writeFileSync(file, fs.readFileSync(EXAMPLE_CONFIG, 'utf8'), { flag: 'wx', mode: 0o600 })
    return { file, created: true }
  } catch (err) {
    if (codeOf(err) === 'EEXIST') return { file, created: false }
    throw new StartError(`cannot create config file ${file}: ${messageOf(err)}`)
  }
}

// The config, and the file it came from (null when there is none and the defaults apply).
export function readConfig(opts: ConfigOptions = {}): { config: Config; file: string | null } {
  const cwd = opts.cwd ?? process.cwd()
  const env = opts.env ?? process.env
  const { file, named } = configLocation({ ...opts, cwd, env })
  const raw = file === null ? undefined : readFile(file, named)
  // The folder relative paths start from: the config file's, or the working folder when there is no file.
  const base = raw === undefined || file === null ? cwd : path.dirname(file)

  const value: unknown = raw ?? {}
  const problem = problemIn(value)
  if (problem !== null) throw new StartError(problem.replace(/^unknown key/, 'unknown config key'))
  // The check above is the proof: the value fits the schema, with its defaults filled in.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const checked = value as Static<typeof ConfigFile>

  let stateDir: string
  if (checked.stateDir !== undefined) stateDir = path.resolve(base, checked.stateDir)
  else {
    const home = stateHome(env)
    if (home === null) {
      throw new StartError('cannot choose a state folder: set "stateDir" in the config, or HOME or XDG_STATE_HOME')
    }
    stateDir = path.join(home, STATE_FOLDER)
  }

  const modulesDir = checked.modulesDir === undefined ? CORE_MODULES_DIR : path.resolve(base, checked.modulesDir)
  const config = { ...checked, stateDir, modulesDir }
  return { config, file: raw === undefined ? null : file }
}

// The JSON object in the file; undefined when there is no file and none was named.
function readFile(file: string, mustExist: boolean): Record<string, unknown> | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') throw new StartError(`cannot read config file ${file}: ${messageOf(e)}`)
    if (mustExist) throw new StartError(`config file ${file} does not exist`)
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StartError(`${file} is not valid JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StartError(`${file} must contain a JSON object`)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a non-null, non-array object, checked above
  return parsed as Record<string, unknown>
}
