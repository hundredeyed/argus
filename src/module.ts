// Imported by modules as 'argus'. Types only.
/* oxlint-disable unicorn/require-module-specifiers, import/no-empty-named-blocks -- the three empty imports load the
   plugins' additions to FastifyInstance (app.pg, app.redis, websocket routes) for every module that imports 'argus' */
import type {} from '@fastify/postgres'
import type {} from '@fastify/redis'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type {} from '@fastify/websocket'
import type {
  FastifyBaseLogger,
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify'

/**
 * The app a module receives: Fastify with the TypeBox type provider already applied, so request.body and a handler's
 * answer are typed by the route's schema. A module names this type when it passes its app to a function of its own.
 * @public (knip: for module authors; nothing in this repository imports it yet)
 */
export type ArgusApp = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>

// oxlint-disable-next-line typescript/no-empty-object-type -- each module adds its API by declaration merging
export interface ArgusModules {}

// oxlint-disable-next-line typescript/no-invalid-void-type -- a module with no API returns nothing: Promise<void>
export type ArgusModule<Api extends object | void = void, Settings = Record<string, unknown>> = (
  app: ArgusApp,
  settings: Settings,
) => Promise<Api>

declare module 'fastify' {
  interface FastifyInstance {
    modules: ArgusModules
  }
  // Every route a module adds says what it does, in one or two sentences: GET /core/skill/<module> lists them, and a
  // module route without one fails the module. The key is the one @fastify/swagger reads too.
  interface FastifySchema {
    description?: string
  }
}
