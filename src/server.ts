import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  FastifyServerOptions,
  InjectOptions,
} from 'fastify'

import pkg from '../package.json' with { type: 'json' }
import { checkAccess, selectProtocol } from './auth.ts'
import type { Config } from './config.ts'
import { answerError, refuse } from './errors.ts'
import { startModules } from './loader.ts'
import { findModules } from './manifest.ts'
import type { Warn } from './manifest.ts'
import { requestLog } from './requests.ts'
import { CORE_VERSION, resolveModules, resolveOptions } from './resolve.ts'
import type { Endpoint, ModuleRecord } from './resolve.ts'
import {
  Health,
  ModuleParams,
  ModuleSkill,
  Requests,
  Restarting,
  SkillIndex,
  Status,
  Updates,
  UpdatesQuery,
  UpdateStarted,
} from './schemas.ts'
import { connectStores } from './stores.ts'
import { updater } from './updates.ts'
import type { Self } from './updates.ts'

const PLUGIN_TIMEOUT_MARGIN_MS = 1000
// What GET /core/skill says the server is.
const CORE_DESCRIPTION =
  'The Argus server: a server whose features all come from modules, run and inspected with its command line, argus. Every request needs the token (Authorization: Bearer <token>), except GET /healthz. A module is served under /api/<module>/; GET /core/skill/<module> lists its endpoints. Errors come as { statusCode, code, error, message }.'
// How long a stop waits for WebSocket peers to answer the close frame before it cuts them.
const WEBSOCKET_CLOSE_GRACE_MS = 1000
// The two headers the token travels in. Fastify's request log holds no headers, so today these paths match nothing:
// they keep the token out of the log should a logger option ever add the headers to it.
const REDACTED = ['req.headers.authorization', 'req.headers["sec-websocket-protocol"]']

export interface BuildOptions {
  config: Config
  token: string
  logger?: FastifyServerOptions['logger']
  // What the process may do to itself, for the routes that update and restart the server. `serve` gives it; a server
  // that is only built (argus check, a test) has none, and those routes answer 501.
  self?: Self
}

const NO_SELF = 'this server cannot update or restart itself: it was not started with argus or node src/main.ts'

// The loader logs every module's state as it is settled, so a caller with a logger gets those lines too.
export async function buildServer(opts: BuildOptions): Promise<FastifyInstance> {
  const { config, token } = opts
  const requests = requestLog()
  // Fastify's plugin timeout bounds the plugins a module registers inside itself (and onReady hooks). The loader
  // bounds a module's own start and onReady hooks at moduleTimeoutMs; the margin keeps Fastify's timer from ever
  // firing for those first, since a timeout there would reach Fastify and stop the whole start.
  const app = Fastify({
    logger: loggerOptions(opts.logger),
    pluginTimeout: config.moduleTimeoutMs + PLUGIN_TIMEOUT_MARGIN_MS,
    forceCloseConnections: true,
    // A request the router refuses (a URL it cannot decode, a route parameter that is too long) is answered here,
    // before any hook runs, so the token is checked here first: without it every such request is 401, which tells an
    // unauthenticated caller nothing about the routes. The websocket plugin's hook has not run either, so request.ws
    // is not set: Node's own verdict on the upgrade stands in for it. Node's HTTP parser sets `upgrade` on every
    // request, true exactly when Node emitted 'upgrade' (the event request.ws comes from); @types/node omits it.
    frameworkErrors: (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
      const upgrade = 'upgrade' in request.raw && request.raw.upgrade === true
      // An upgrade's socket has left Node's HTTP server, so closing the server neither waits for nor cuts it. The
      // websocket plugin destroys it in an onResponse hook, which does not run here: it is destroyed once answered.
      if (upgrade) reply.raw.once('finish', () => request.raw.socket.destroy())
      // No hook runs for these, so the answer is kept for GET /core/requests here.
      else {
        reply.raw.once('finish', () => {
          requests.add({
            method: request.method,
            url: request.url,
            status: reply.statusCode,
            elapsedMs: reply.elapsedTime,
          })
        })
      }
      const access = checkAccess(request.headers, token, upgrade)
      if (!access.ok) refuse(reply, 401, 'ARGUS_UNAUTHORIZED', access.message)
      else reply.send(error) // with the token, Fastify's own answer
    },
  })

  let records: ModuleRecord[] = []
  // Settled when every module has started or failed, or the start was refused: app.argus.inject waits for it.
  const modulesStarted = Promise.withResolvers<undefined>()
  // A refused start with no call waiting must not be an unhandled rejection; a waiting call gets the error itself.
  modulesStarted.promise.catch(() => undefined)
  try {
    await app.register(websocket, { options: { handleProtocols: selectProtocol }, preClose: closeWebSockets })

    // Added after the websocket plugin: added before it, a refused upgrade keeps app.close() from finishing.
    // request.ws is the plugin's own verdict on an upgrade, set by its hook before this. It decides both that the
    // health route is open only to a plain request and that only a real upgrade may carry the token as a subprotocol
    // entry. Which route the request matched is the router's answer (routeOptions), not something read off the URL.
    app.addHook('onRequest', async (request, reply) => {
      if (request.routeOptions.url === '/healthz' && request.method === 'GET' && !request.ws) return
      const access = checkAccess(request.headers, token, request.ws)
      if (!access.ok) return refuse(reply, 401, 'ARGUS_UNAUTHORIZED', access.message)
    })

    // Every answered request is kept for GET /core/requests, whatever its status and whoever asked: a refused one, one
    // no route matched, one a module made through app.argus.inject. Added here, before the modules, so their routes
    // inherit it. Left out: the two routes a client polls, which would only fill the ring, and WebSocket upgrades,
    // whose answer is a connection that stays open.
    app.addHook('onResponse', async (request, reply) => {
      if (request.ws) return
      const route = request.routeOptions.url
      if (request.method === 'GET' && (route === '/healthz' || route === '/core/requests')) return
      requests.add({
        method: request.method,
        url: request.url,
        status: reply.statusCode,
        elapsedMs: reply.elapsedTime,
      })
    })

    // app.argus.inject: a route of this server called from inside it, as the operator. The core puts the token on the
    // request; a module never sees it. A module is trusted code in this process already; this spares it reading the
    // token file, and keeps the token in one place.
    // A call made while the modules start waits until they all have: Fastify's inject starts a server that has not
    // started, after which nothing can be registered, and the next module's register would refuse the whole start.
    // So a module must not await such a call in its start function: the call would wait for the module itself.
    app.decorate('argus', {
      inject: async (options: InjectOptions) => {
        await modulesStarted.promise
        return app.inject({ ...options, headers: { ...options.headers, authorization: `Bearer ${token}` } })
      },
    })

    // Errors are answered by Fastify in its own shape; this only keeps the detail of a server fault out of the answer.
    // A module that wants its own answers sets an error handler on its own scope.
    app.setErrorHandler(answerError)

    // The schemas are TypeBox definitions: each answer is serialized by its schema and type-checked against it.
    const typed = app.withTypeProvider<TypeBoxTypeProvider>()

    // The core's own routes, for GET /core/skill: every route added before the modules are.
    const coreEndpoints: Endpoint[] = []
    app.addHook('onRoute', (route) => {
      if (route.url.startsWith('/api/')) return
      const methods = Array.isArray(route.method) ? route.method : [route.method]
      for (const method of methods) {
        if (method === 'HEAD') continue
        const { params, querystring, response } = route.schema ?? {}
        coreEndpoints.push({
          method,
          url: route.url,
          description: route.schema?.description ?? '',
          websocket: false,
          schema: {
            ...(params !== undefined && { params }),
            ...(querystring !== undefined && { querystring }),
            ...(response !== undefined && { response }),
          },
        })
      }
    })

    // The one route open without the token, and only to a plain GET.
    typed.get(
      '/healthz',
      {
        schema: {
          description: 'Whether the server is up. The only route that needs no token, and only as a plain GET.',
          response: { 200: Health },
        },
      },
      async () => ({ status: 'ok' as const }),
    )

    typed.get(
      '/core/skill',
      {
        schema: {
          description:
            "What an agent needs first: the core's endpoints, and every module with what it does and how many endpoints it has.",
          response: { 200: SkillIndex },
        },
      },
      async () => ({
        version: pkg.version,
        description: CORE_DESCRIPTION,
        endpoints: coreEndpoints,
        modules: records.map((r) => ({
          name: r.name,
          version: r.version,
          description: r.description,
          state: r.state,
          endpoints: r.endpoints.length,
        })),
      }),
    )

    typed.get(
      '/core/skill/:module',
      {
        schema: {
          description:
            'Everything about one module: what it does, its state, what it needs, and every endpoint with what it does and the schemas of what it takes and answers.',
          params: ModuleParams,
          response: { 200: ModuleSkill },
        },
      },
      async (request, reply) => {
        // Of two folders with one name, the first answers for it, as it does on the prefix.
        const r = records.find((m) => m.claimed && m.name === request.params.module)
        if (r === undefined) {
          return refuse(reply, 404, 'ARGUS_MODULE_UNKNOWN', `no module named "${request.params.module}"`)
        }
        return {
          name: r.name,
          folder: r.folder,
          version: r.version,
          description: r.description,
          state: r.state,
          argusCore: r.core,
          core: CORE_VERSION,
          needs: r.needs,
          moduleVersions: { ...r.moduleRanges },
          warnings: r.warnings,
          endpointsKnown: r.loaded,
          endpoints: r.endpoints,
          ...(r.updated !== null && { updated: r.updated }),
          ...(r.author !== null && { author: r.author }),
          ...(r.repository !== null && { repository: r.repository }),
          ...(r.doc !== null && { doc: r.doc }),
          ...(r.settings !== null && { settings: { ...r.settings } }),
          ...(r.error !== undefined && { error: r.error }),
        }
      },
    )

    typed.get(
      '/core/status',
      {
        schema: {
          description: 'The stores the config enables, and every module with its state and, when it failed, why.',
          response: { 200: Status },
        },
      },
      async () => ({
        version: pkg.version,
        stores: { postgres: config.postgres.enabled, redis: config.redis.enabled },
        modules: records.map((r) => ({
          name: r.name,
          folder: r.folder,
          version: r.version,
          state: r.state,
          ...(r.warnings.length > 0 && { warnings: r.warnings }),
          ...(r.error !== undefined && { error: r.error }),
          needs: r.needs,
        })),
      }),
    )

    typed.get(
      '/core/requests',
      {
        schema: {
          description:
            'The last 1000 requests the server answered, newest first: when each arrived, its method, its path without the query, the module of /api/<module>/ (null for the core), the status and the milliseconds it took. Kept in memory only; this route and GET /healthz are not in it.',
          response: { 200: Requests },
        },
      },
      async () => ({ entries: requests.entries() }),
    )

    // The server updating and restarting itself. Not for AI agents: none of the three has schema.agent.
    const { self } = opts
    const updates = self === undefined ? undefined : updater(self, config.stateDir, app.log)

    typed.get(
      '/core/updates',
      {
        schema: {
          description:
            'Whether a newer argus (the core, by the branch its checkout follows) or newer versions of the installed modules can be taken, as the last check found: per module where it is, the newest there is, what it would move to and why not further. Answers at once; a check older than a minute, or refresh=true, starts a new one in the background (checking: true, ask again in a few seconds). Also whether an update runs, and how the last one ended.',
          querystring: UpdatesQuery,
          response: { 200: Updates },
        },
      },
      async (request, reply) => {
        if (updates === undefined) return refuse(reply, 501, 'ARGUS_UNSUPPORTED', NO_SELF)
        return updates.state(request.query.refresh === true)
      },
    )

    typed.post(
      '/core/update',
      {
        schema: {
          description:
            'Updates the server as argus update does: the core and every installed module move to the newest versions that break no module, checked against the module contract, or nothing moves. Answers 202 at once; GET /core/updates says updating: true meanwhile. When something moved the server restarts itself (the connection drops for a moment), and `last` in GET /core/updates then says what moved, or why nothing did. 409 while an update runs.',
          response: { 202: UpdateStarted },
        },
      },
      async (_request, reply) => {
        if (updates === undefined) return refuse(reply, 501, 'ARGUS_UNSUPPORTED', NO_SELF)
        if (!updates.start()) return refuse(reply, 409, 'ARGUS_UPDATE_RUNNING', 'an update is running already')
        return reply.code(202).send({ started: true as const })
      },
    )

    typed.post(
      '/core/restart',
      {
        schema: {
          description:
            'Restarts the server in place: it stops as on a signal and starts again in the same process, with the code and the config as they are on disk now, as argus restart does for a background server. Answers 202, then restarts; ask GET /healthz until it answers again. 409 while an update runs, which restarts the server itself.',
          response: { 202: Restarting },
        },
      },
      async (_request, reply) => {
        if (self === undefined || updates === undefined) return refuse(reply, 501, 'ARGUS_UNSUPPORTED', NO_SELF)
        if (updates.busy()) return refuse(reply, 409, 'ARGUS_UPDATE_RUNNING', 'an update is running: it restarts')
        // Once the answer is out: the restart closes every connection.
        reply.raw.once('finish', () => {
          self.restart()
        })
        return reply.code(202).send({ restarting: true as const })
      },
    )

    await connectStores(app, config)

    const warn: Warn = (fields, message) => {
      app.log.warn(fields, message)
    }
    const configured = Object.keys(config.modules)
    const resolved = resolveModules(await findModules(config.modulesDir, warn), resolveOptions(config))
    records = resolved.records
    for (const r of records) {
      for (const warning of r.warnings) app.log.warn({ module: r.name, warning }, 'module warning')
    }
    const claimed = new Set(records.filter((r) => r.claimed).map((r) => r.name))
    for (const name of configured) {
      if (!claimed.has(name)) {
        app.log.warn({ module: name }, 'the config has an entry for a module that is not in the modules folder')
      }
    }
    await startModules(app, records, resolved.order, {
      timeoutMs: config.moduleTimeoutMs,
      settings: (name) => (Object.hasOwn(config.modules, name) ? config.modules[name]?.settings : undefined) ?? {},
    })

    modulesStarted.resolve(undefined)

    await app.ready()
    return await app
  } catch (err) {
    modulesStarted.reject(new Error('the server did not start'))
    // Nothing is left open when the start fails.
    await app.close().catch((closeErr: unknown) => {
      app.log.error({ err: closeErr }, 'closing after a failed start failed')
    })
    throw err
  }
}

// The logger options with the token's headers redacted; no logger when none is asked for.
function loggerOptions(logger: BuildOptions['logger']): FastifyServerOptions['logger'] {
  if (logger === undefined || logger === false) return false
  if (logger === true) return { redact: REDACTED }
  // The caller's own redaction stays; the token's headers are added to it.
  const { redact } = logger
  if (redact === undefined) return { ...logger, redact: REDACTED }
  if (Array.isArray(redact)) return { ...logger, redact: [...redact, ...REDACTED] }
  return { ...logger, redact: { ...redact, paths: [...redact.paths, ...REDACTED] } }
}

// The websocket plugin's own preClose only starts the close handshake, and `ws` then waits 30 s for the peer's close
// frame; Fastify runs the onClose hooks only once those sockets are gone. So: a close frame to every client, a grace
// for the peers to answer, then the clients still open are cut. A client that errors meanwhile (a protocol violation,
// say) is cut like a silent one.
async function closeWebSockets(this: FastifyInstance): Promise<void> {
  const wss = this.websocketServer
  const open = [...wss.clients]
  const closed = Promise.allSettled(open.map((client) => once(client, 'close')))
  for (const client of open) {
    try {
      client.close(1001, 'server stopping')
    } catch {
      client.terminate()
    }
  }
  await Promise.race([closed, delay(WEBSOCKET_CLOSE_GRACE_MS, undefined, { ref: false })])
  for (const client of wss.clients) client.terminate()
  await new Promise<void>((resolve) => {
    wss.close(() => {
      resolve()
    })
  })
}
