// Running the server: what `node src/main.ts` and `argus serve` both call.
import net from 'node:net'

import closeWithGrace from 'close-with-grace'

import { prepareDefaults, readConfig } from './config.ts'
import type { Config, ConfigOptions } from './config.ts'
import { StartError, codeOf } from './errors.ts'
import { buildServer } from './server.ts'
import { withTimeout } from './timeout.ts'
import { readOrCreateToken } from './token.ts'

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']

function isLoopback(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true
  return net.isIPv4(host) && host.startsWith('127.')
}

function listenError(err: unknown, config: Config): unknown {
  const code = codeOf(err)
  if (typeof code !== 'string' || !(err instanceof Error)) return err
  const where = `${config.listen.host}:${config.listen.port}`
  if (code === 'EADDRINUSE') return new StartError(`cannot listen on ${where}: address already in use`)
  if (code.startsWith('E')) return new StartError(`cannot listen on ${where}: ${err.message}`)
  return err
}

// The ARGUS_LOG level, 'info' when unset.
function logLevel(value: string | undefined): string {
  if (value === undefined) return 'info'
  if (!LOG_LEVELS.includes(value))
    throw new StartError(`ARGUS_LOG "${value}" is not a log level (one of ${LOG_LEVELS.join(', ')})`)
  return value
}

// Starts the server of the config and keeps it running until a signal or an uncaught error stops it (see closeWithGrace
// below). Resolves once it listens. A refused start throws: a StartError for the operator's mistakes (the config, the
// token file, ARGUS_LOG, the address), anything else for a fault; nothing is left open then. Used by `node src/main.ts`
// and by `argus serve`, so both run the same server in their own process.
export async function serve(opts: ConfigOptions = {}): Promise<void> {
  const env = opts.env ?? process.env
  // A first start makes the default config from the example; the log says so once there is a log.
  const made = prepareDefaults({ ...opts, env })
  const { config, file: configFile } = readConfig({ ...opts, env })
  const { token, file: tokenFile } = readOrCreateToken(config.stateDir)
  const level = logLevel(env.ARGUS_LOG)
  const app = await buildServer({ config, token, logger: { level } })

  // SIGINT or SIGTERM stops the server, and so does an uncaught exception or an unhandled rejection (exit code 1
  // then). A second signal or error, or a stop longer than shutdownTimeoutMs, ends the process at once with exit code
  // 1. Every other signal keeps Node's default action; for SIGHUP that matters: once the terminal is gone, a clean
  // stop could hang writing the log to it.
  const server = app
  const grace = closeWithGrace(
    {
      delay: config.shutdownTimeoutMs,
      skip: ['SIGHUP', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGSEGV', 'SIGUSR2'],
      // The package's own lines put their values in the message; these put them in fields.
      logger: false,
      onSecondSignal: (signal) => {
        server.log.error({ signal }, 'second signal, exiting at once')
      },
      onSecondError: (err) => {
        server.log.error({ err }, 'second error, exiting at once')
      },
      onTimeout: (delay) => {
        server.log.error({ shutdownTimeoutMs: delay }, 'stop took longer than shutdownTimeoutMs')
      },
    },
    async ({ signal, err }) => {
      if (err === undefined) server.log.info({ signal }, 'stopping')
      else server.log.error({ err }, 'stopping after an error')
      try {
        await server.close()
      } catch (closeErr) {
        server.log.error({ err: closeErr }, 'stop failed')
        throw closeErr
      }
      server.log.info('stopped')
    },
  )

  if (made?.created === true) app.log.info({ config: made.file }, 'config file created from the example')
  app.log.info(
    { config: configFile, modulesDir: config.modulesDir },
    configFile === null ? 'no config file: the defaults apply' : 'config file read',
  )
  app.log.info({ file: tokenFile }, 'token file')
  if (!isLoopback(config.listen.host)) {
    app.log.warn({ host: config.listen.host }, 'listen.host is not a loopback address: the token travels as plain HTTP')
  }

  try {
    await app.listen({ host: config.listen.host, port: config.listen.port })
  } catch (err) {
    // The listen error is the one to report, whatever the close does.
    await withTimeout(app.close(), config.shutdownTimeoutMs, () => new Error('close timed out')).catch(() => undefined)
    // Nothing is left to stop. Its handlers would otherwise stay: on beforeExit, once the event loop is empty, the
    // package runs the stop again and exits with code 0, over the caller's report of the refused start.
    grace.uninstall()
    throw listenError(err, config)
  }
  const address = app.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : undefined
  app.log.info({ host: config.listen.host, port }, 'listening')
}
