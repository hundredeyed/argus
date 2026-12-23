// The command line: `node src/main.ts [serve] [--config <path>]`, `node src/main.ts token [--config <path>]` and
// `node src/main.ts init`, which makes the default config file from the example when there is none (npm install runs
// it).
// Exit codes: 0 after a clean stop or after `token`; 1 for a refused start, a stop after an uncaught error, a stop
// that overran or a second signal; 2 for a usage error. A signal during the start ends the process as signals do.
import { parseArgs } from 'node:util'

import { prepareDefaults, readConfig } from './config.ts'
import { StartError, messageOf } from './errors.ts'
import { readOrCreateToken } from './token.ts'

const USAGE = 'usage: node src/main.ts [serve | token | init] [--config <path>]'

function usageError(reason: string): never {
  process.stderr.write(`${USAGE}\n${reason}\n`)
  process.exit(2)
}

type Command = 'serve' | 'token' | 'init'

function parse(argv: string[]): { command: Command; configPath?: string } {
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: { config: { type: 'string' } }, allowPositionals: true, strict: true })
  } catch (err) {
    usageError(messageOf(err))
  }
  const [command = 'serve', unexpected] = parsed.positionals
  if (command !== 'serve' && command !== 'token' && command !== 'init') usageError(`unknown command "${command}"`)
  if (unexpected !== undefined) usageError(`unexpected argument "${unexpected}"`)
  return { command, configPath: parsed.values.config }
}

// A refused start: one line on stderr for a StartError, the stack for anything else.
function refuse(err: unknown): never {
  if (err instanceof StartError) process.stderr.write(`argus: ${err.message}\n`)
  else process.stderr.write(`${(err instanceof Error ? err.stack : undefined) ?? String(err)}\n`)
  process.exit(1)
}

async function main(): Promise<void> {
  const { command, configPath } = parse(process.argv.slice(2))
  try {
    if (command === 'serve') {
      // Imported here, so that token and init do not load Fastify and the store clients.
      const { serve } = await import('./serve.ts')
      await serve({ path: configPath, cwd: process.cwd(), env: process.env })
      return
    }
    const where = { path: configPath, cwd: process.cwd(), env: process.env }
    const made = prepareDefaults(where)
    if (command === 'init') {
      if (made === null)
        process.stdout.write('argus: a config file is named (--config or ARGUS_CONFIG); nothing to make\n')
      else
        process.stdout.write(
          `argus: config file ${made.file} ${made.created ? 'created from the example' : 'exists, left as it is'}\n`,
        )
      return
    }
    // Said on stderr, so `TOKEN=$(node src/main.ts token)` keeps only the token.
    if (made?.created === true) process.stderr.write(`argus: created config file ${made.file} from the example\n`)
    const { config } = readConfig(where)
    process.stdout.write(`${readOrCreateToken(config.stateDir).token}\n`)
  } catch (err) {
    refuse(err)
  }
}

await main()
