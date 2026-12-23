#!/usr/bin/env node
// The operator's command line, `argus`. It reads the config the way the server does (--config, else ARGUS_CONFIG, else
// ~/.config/argus/config.json, made from the example on first use), runs the server in its own process with `serve`, and talks to a running
// server only for `status`. Exit codes: 0 when done (for `serve`: after a clean stop), 1 when a command or the start
// is refused, 2 for a wrong command line.
import { parseArgs } from 'node:util'

import { StartError, messageOf } from '../../src/errors.ts'
import pkg from '../package.json' with { type: 'json' }
import { CliError, paint, paintErr, print } from './output.ts'

// Only what every command needs is imported here. A command imports its own code when it runs (run() below): the
// server's packages (Fastify, the store clients) take longer to load than most commands take to do their work.

// The commands: name, a short line for `argus` alone, a longer one for --help.
const COMMAND_HELP = [
  ['start', 'start the server in the background', 'start the server in the background; returns once it listens'],
  ['stop', 'stop the background server', 'stop the server argus start started, and wait until it has stopped'],
  ['restart', 'restart it, applying the config', 'stop the background server and start it again, applying the config'],
  ['logs', 'its log (-f to follow)', 'the log of the background server: the last -n lines (40), -f to follow'],
  [
    'serve',
    'run the server in this terminal instead',
    'run the server in this terminal (foreground), logging JSON lines, until Ctrl-C or SIGTERM',
  ],
  [
    'status',
    'what the running server runs',
    'what the running server runs, and what in the config it does not run yet',
  ],
  [
    'modules',
    'what the next start would run (no server needed)',
    'what the next start would run, from the modules folder and the config',
  ],
  ['enable <module>', 'enable a module in the config', 'enable a module in the config (takes a restart)'],
  ['disable <module>', 'disable a module in the config', 'disable a module in the config (takes a restart)'],
  [
    'install [<repo>[@<ver>]]',
    'install a module from its git repository',
    'clone a module (owner/repo, a git URL or a path) at its newest version, an exact one, a range or a branch, and record it in the config; alone, every module the config records',
  ],
  [
    'update [<module>]',
    'update argus and installed modules, breaking none',
    'move argus itself (the branch its checkout follows) and installed modules to the newest versions that break no module; what cannot move says why (--dry-run: say, change nothing; a module named: only it)',
  ],
  ['remove <module>', 'remove an installed module', 'delete a module installed with install, unless another needs it'],
  [
    'check [<module>]',
    'check modules against the contract',
    'start the modules here, listening nowhere, and check each against docs/module-contract.md (exit 1 on errors)',
  ],
  [
    'skill [<module> | all]',
    "a module's endpoints, for agents",
    'what a module does and every endpoint it has, as Markdown (from the running server); without a module, an overview; all: the overview and every module',
  ],
  [
    'settings [<name> [on|off]]',
    'show or change argus settings (autoRestart)',
    'list the settings, show one, or set it (autoRestart: enable and disable restart the server)',
  ],
  ['token', 'print the access token', 'print the access token'],
  [
    'version',
    'the versions of argus and the server',
    'the version of argus, of the Argus server when it answers, and of Node',
  ],
] as const

const OPTION_HELP = [
  ['--config <path>', 'the config file, as for the server; else ARGUS_CONFIG, else ~/.config/argus/config.json'],
  ['--json', 'status, modules, skill, check, update and version: print JSON; logs: the raw JSON lines'],
  ['-f, --follow', 'logs: keep printing new lines until Ctrl-C'],
  ['-n, --lines <n>', 'logs: how many of the last lines to print first (40)'],
  ['--dry-run', 'update: what it would update, and why not; nothing is changed'],
  ['--help, -h', 'this help'],
  ['--version, -v', 'the same as argus version'],
] as const

const WIDTH = 28

const list = (entries: readonly (readonly [string, string])[]) =>
  entries.map(([name, text]) => `  ${paint('cyan', name.padEnd(WIDTH))}${text}`).join('\n')

const agentNote = () =>
  `${paint(['magenta', 'bold'], 'AI agent?')} Run ${paint('cyan', 'argus skill')} for detailed instructions.`

// What `argus` alone prints: what the tool is, the commands, and where to go next.
function about(): string {
  return `${paint('bold', `argus ${pkg.version}`)} ${paint('dim', '—')} the command line of the Argus server

The Argus server is a Node.js server whose features all come from module folders. argus starts and
stops it, shows which modules it runs and why one failed, turns them on and off in its config, and
tells an AI agent how to use all of it.

${paint('bold', 'commands:')}
${list(COMMAND_HELP.map(([name, short]) => [name, short] as const))}

Run ${paint('cyan', 'argus --help')} for the options and details.
${agentNote()}`
}

function usage(): string {
  return `${paint('bold', 'usage:')} argus <command> [--config <path>] [--json]

${paint('bold', 'commands:')}
${list(COMMAND_HELP.map(([name, , long]) => [name, long] as const))}

${paint('bold', 'options:')}
${list(OPTION_HELP)}

${agentNote()}`
}

const COMMANDS = [
  'start',
  'stop',
  'restart',
  'logs',
  'serve',
  'status',
  'modules',
  'enable',
  'disable',
  'install',
  'update',
  'remove',
  'settings',
  'skill',
  'check',
  'token',
  'version',
] as const
type Command = (typeof COMMANDS)[number]

// The commands that can print JSON.
const JSON_COMMANDS = new Set<Command>(['status', 'modules', 'logs', 'skill', 'check', 'update', 'version'])

const isCommand = (value: string): value is Command => (COMMANDS as readonly string[]).includes(value)

// The reason first, where it is seen; the help is one command away.
function usageError(reason: string): never {
  process.stderr.write(`${paintErr(['red', 'bold'], 'argus:')} ${reason}\nRun argus --help for the commands.\n`)
  process.exit(2)
}

function exitWith(text: string): never {
  print(text)
  process.exit(0)
}

interface Args {
  command: Command
  module: string | undefined // enable, disable, update, remove: the module; install: the repository; settings: the setting
  value: string | undefined // settings: the value to set
  configPath: string | undefined
  json: boolean
  follow: boolean
  lines: number
  dryRun: boolean
}

const DEFAULT_LOG_LINES = 40

function parse(argv: string[]): Args {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        follow: { type: 'boolean', short: 'f' },
        lines: { type: 'string', short: 'n' },
        'dry-run': { type: 'boolean' },
      },
      allowPositionals: true,
      strict: true,
    })
  } catch (err) {
    usageError(messageOf(err))
  }
  if (parsed.values.help === true) exitWith(usage())
  // --version is `argus version`, with the other options it was given.
  if (parsed.values.version === true) parsed.positionals.unshift('version')
  const [command, module, value, unexpected] = parsed.positionals
  if (command === undefined) {
    if (argv.length === 0) exitWith(about())
    usageError('no command given')
  }
  if (!isCommand(command)) usageError(`unknown command "${command}"`)
  const takesModule = command === 'enable' || command === 'disable' || command === 'remove'
  if (takesModule && module === undefined) usageError(`${command} needs a module name`)
  const mayTakeOne = takesModule || ['skill', 'check', 'install', 'update'].includes(command)
  const extra = command === 'settings' ? unexpected : mayTakeOne ? value : module
  if (extra !== undefined) usageError(`unexpected argument "${extra}"`)
  const dryRun = parsed.values['dry-run'] === true
  if (dryRun && command !== 'update') usageError('--dry-run applies only to update')
  const json = parsed.values.json === true
  if (json && !JSON_COMMANDS.has(command)) usageError(`--json does not apply to ${command}`)
  const follow = parsed.values.follow === true
  const linesText = parsed.values.lines
  if ((follow || linesText !== undefined) && command !== 'logs') usageError(`-f and -n apply only to logs`)
  const lines = linesText === undefined ? DEFAULT_LOG_LINES : Number(linesText)
  if (!Number.isSafeInteger(lines) || lines < 0) usageError(`-n takes a number of lines, not "${String(linesText)}"`)
  return { command, module, value, configPath: parsed.values.config, json, follow, lines, dryRun }
}

async function run({ command, module, value, configPath, json, follow, lines, dryRun }: Args): Promise<void> {
  switch (command) {
    case 'install': {
      const { installCommand } = await import('./install.ts')
      return installCommand(module, { configPath })
    }
    case 'update': {
      const { updateCommand } = await import('./install.ts')
      return updateCommand(module, { configPath, dryRun, json })
    }
    case 'remove': {
      const { removeCommand } = await import('./install.ts')
      // parse() makes sure remove has its module.
      return removeCommand(module ?? '', { configPath })
    }
    case 'version': {
      const { versionCommand } = await import('./version.ts')
      return versionCommand({ configPath, json })
    }
    case 'check': {
      const { checkCommand } = await import('./check.ts')
      return checkCommand(module, { configPath, json })
    }
    case 'skill': {
      const { skillCommand } = await import('./skills.ts')
      return skillCommand(module, { configPath, json })
    }
    case 'settings': {
      const { settingsCommand } = await import('./settings.ts')
      settingsCommand(module, value, { configPath })
      return
    }
    case 'start': {
      const { startCommand } = await import('./daemon.ts')
      return startCommand({ configPath })
    }
    case 'stop': {
      const { stopCommand } = await import('./daemon.ts')
      return stopCommand({ configPath })
    }
    case 'restart': {
      const { restartCommand } = await import('./daemon.ts')
      return restartCommand({ configPath })
    }
    case 'logs': {
      const { logsCommand } = await import('./logs.ts')
      return logsCommand({ configPath, json, follow, lines })
    }
    case 'serve': {
      const { serve } = await import('../../src/serve.ts')
      // Returns once the server listens; the process then lives until a signal or an error stops the server.
      return serve({ path: configPath })
    }
    case 'status': {
      const { statusCommand } = await import('./status.ts')
      return statusCommand({ configPath, json })
    }
    case 'modules': {
      const { modulesCommand } = await import('./modules.ts')
      return modulesCommand({ configPath, json })
    }
    case 'enable':
    case 'disable': {
      const { toggleCommand } = await import('./toggle.ts')
      // parse() makes sure enable and disable have their module.
      return toggleCommand(module ?? '', command === 'enable', { configPath })
    }
    case 'token': {
      const { readConfig } = await import('../../src/config.ts')
      const { readOrCreateToken } = await import('../../src/token.ts')
      const { config } = readConfig({ path: configPath })
      print(readOrCreateToken(config.stateDir).token)
      return
    }
  }
}

// Every command works on the default config, so the first one makes it, as the server's first start would.
async function ensureConfig(configPath: string | undefined): Promise<void> {
  const { prepareDefaults } = await import('../../src/config.ts')
  const made = prepareDefaults({ path: configPath })
  if (made?.created === true) {
    process.stderr.write(`${paintErr('dim', `argus: created config file ${made.file} from the example`)}\n`)
  }
}

try {
  const args = parse(process.argv.slice(2))
  await ensureConfig(args.configPath)
  await run(args)
} catch (err) {
  // A refusal is one line; anything else is a fault, printed with its stack.
  if (err instanceof CliError || err instanceof StartError)
    process.stderr.write(`${paintErr(['red', 'bold'], 'argus:')} ${err.message}\n`)
  else process.stderr.write(`${(err instanceof Error ? err.stack : undefined) ?? String(err)}\n`)
  process.exitCode = 1
}
