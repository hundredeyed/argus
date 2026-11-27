// Talking to a running server: where it answers, and its core routes, each answer checked against its schema.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import type { Config } from '../../src/config.ts'
import { codeOf, messageOf } from '../../src/errors.ts'
import { ModuleSkill, SkillIndex, Status } from '../../src/schemas.ts'
import type { ModuleSkillAnswer, SkillIndexAnswer, StatusAnswer } from '../../src/schemas.ts'
import { readOrCreateToken } from '../../src/token.ts'
import { validator } from '../../src/validate.ts'
import { CliError } from './output.ts'

const REQUEST_TIMEOUT_MS = 3000

const problemInStatus = validator(Status, 'status')
const problemInIndex = validator(SkillIndex, 'skill')
const problemInModuleSkill = validator(ModuleSkill, 'skill')

// Where the server of this config answers. A server listening on every address is reached on loopback. `listening`
// is the port a background server reported, which counts when the config asks for any free port (0).
export function serverUrl(config: Config, listening: number | null = null): URL {
  const { host } = config.listen
  const port = config.listen.port === 0 && listening !== null ? listening : config.listen.port
  if (port === 0) throw new CliError('listen.port is 0 in the config, so the port the server got is not known')
  const reach = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return new URL(`http://${net.isIPv6(reach) ? `[${reach}]` : reach}:${String(port)}`)
}

// The server of this config, and the token to reach it. A missing token means no server ever started with this
// config: asking does not make one.
export function connect(config: Config, listening: number | null): { server: URL; token: string; tokenFile: string } {
  const server = serverUrl(config, listening)
  if (!fs.existsSync(path.join(config.stateDir, 'token'))) {
    throw new CliError(`no token in ${config.stateDir}: no server has started with this config`)
  }
  const { token, file } = readOrCreateToken(config.stateDir)
  return { server, token, tokenFile: file }
}

// GET a core route and check the answer against its schema; a refusal comes back as its own message.
async function getJson<T>(
  server: URL,
  route: string,
  token: string,
  tokenFile: string,
  problemIn: (value: unknown) => string | null,
): Promise<T> {
  let answer: Response
  try {
    answer = await fetch(new URL(route, server), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new CliError(`the server at ${server.host} did not answer within ${REQUEST_TIMEOUT_MS} ms`)
    }
    // fetch reports a refused connection as a TypeError whose cause is the system error.
    const cause = err instanceof Error ? err.cause : undefined
    if (codeOf(cause) === 'ECONNREFUSED') {
      throw new CliError(`no server is listening at ${server.host}: is it running, with this config?`)
    }
    throw new CliError(`cannot reach the server at ${server.host}: ${messageOf(cause ?? err)}`)
  }
  if (answer.status === 401) {
    throw new CliError(`the server at ${server.host} refused the token in ${tokenFile}: it runs with another stateDir`)
  }
  let body: unknown
  try {
    body = await answer.json()
  } catch {
    throw new CliError(`the server at ${server.host} answered GET ${route} with something that is not JSON`)
  }
  // Fastify's own 404 has no code: the route itself is missing, so the server runs code older than this argus.
  const code = typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined
  if (answer.status === 404 && code === undefined) {
    throw new CliError(
      `the server at ${server.host} runs an older argus that has no GET ${route}: restart it to run this one (argus restart)`,
    )
  }
  if (!answer.ok) {
    // The server's refusals are in Fastify's shape; their message is the reason.
    const message = typeof body === 'object' && body !== null && 'message' in body ? body.message : undefined
    throw new CliError(
      typeof message === 'string'
        ? message
        : `the server at ${server.host} answered ${String(answer.status)} to GET ${route}`,
    )
  }
  const problem = problemIn(body)
  if (problem !== null) throw new CliError(`the server at ${server.host} is not an argus server: ${problem}`)
  // The check above is the proof: the answer fits the schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return body as T
}

export function fetchStatus(server: URL, token: string, tokenFile: string): Promise<StatusAnswer> {
  return getJson<StatusAnswer>(server, '/core/status', token, tokenFile, problemInStatus)
}

export function fetchSkillIndex(server: URL, token: string, tokenFile: string): Promise<SkillIndexAnswer> {
  return getJson<SkillIndexAnswer>(server, '/core/skill', token, tokenFile, problemInIndex)
}

export function fetchModuleSkill(
  server: URL,
  token: string,
  tokenFile: string,
  module: string,
): Promise<ModuleSkillAnswer> {
  return getJson<ModuleSkillAnswer>(
    server,
    `/core/skill/${encodeURIComponent(module)}`,
    token,
    tokenFile,
    problemInModuleSkill,
  )
}
