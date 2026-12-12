import { STATUS_CODES } from 'node:http'

import type { FastifyReply, FastifyRequest } from 'fastify'

export class StartError extends Error {}

// The codes of the core's own refusals, next to Fastify's FST_ERR_* codes in the same field.
export type RefusalCode =
  | 'ARGUS_UNAUTHORIZED'
  | 'ARGUS_MODULE_FAILED'
  | 'ARGUS_MODULE_DISABLED'
  | 'ARGUS_MODULE_UNKNOWN'
  | 'ARGUS_UNSUPPORTED'
  | 'ARGUS_UPDATE_RUNNING'

// A refusal by the core, in the shape of Fastify's own error answers: { statusCode, code, error, message }.
export function refuse(reply: FastifyReply, status: number, code: RefusalCode, message: string): FastifyReply {
  return reply.code(status).send({ statusCode: status, code, error: STATUS_CODES[status], message })
}

// The root error handler. Fastify answers every error itself, in its own shape, except that a fault in the server
// (a 5xx) does not tell the caller what went wrong: the error goes to the log, under the request's id. The status is
// chosen as Fastify chooses it: one the handler set on the reply, else the error's own, else 500.
export function answerError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const status = reply.statusCode >= 400 ? reply.statusCode : statusOf(error)
  if (status < 500) return reply.code(status).send(error)
  request.log.error({ err: error }, 'request failed')
  return reply.code(status).send({ statusCode: status, error: STATUS_CODES[status], message: 'internal error' })
}

// The status an error asks for when that is an error status, else 500.
function statusOf(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 500
  const status = 'statusCode' in error ? error.statusCode : 'status' in error ? error.status : undefined
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

// The `code` of a system or framework error; undefined when the value carries none.
export function codeOf(err: unknown): unknown {
  return typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
}

// What to print for a caught value: an Error's message, anything else as text.
export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
