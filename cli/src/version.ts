// `argus version` (and --version, -v): the version of argus itself, of the Argus server of this config when one
// answers, and of Node. argus and the server are versioned apart, so both are shown.
import { readConfig } from '../../src/config.ts'
import pkg from '../package.json' with { type: 'json' }
import { connect, fetchStatus } from './client.ts'
import { liveDaemon } from './daemon.ts'
import { CliError, field, paint, print, printJson } from './output.ts'

export async function versionCommand(opts: { configPath: string | undefined; json: boolean }): Promise<void> {
  const { config } = readConfig({ path: opts.configPath })
  let server: { version: string; url: string } | null = null
  let reason = ''
  try {
    const { server: url, token, tokenFile } = connect(config, liveDaemon(config.stateDir)?.port ?? null)
    server = { version: (await fetchStatus(url, token, tokenFile)).version, url: url.origin }
  } catch (err) {
    if (!(err instanceof CliError)) throw err
    reason = err.message
  }
  if (opts.json) {
    printJson({ argus: pkg.version, server, node: process.versions.node })
    return
  }
  print(field('argus', pkg.version))
  print(
    field(
      'server',
      server === null
        ? paint('dim', `not reached: ${reason}`)
        : `Argus server ${server.version} ${paint('dim', `at ${server.url}`)}`,
    ),
  )
  print(field('node', process.versions.node))
}
