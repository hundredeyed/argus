import { pathToFileURL } from 'node:url'

import type { FastifyInstance, FastifyReply, RouteOptions } from 'fastify'

import { codeOf, messageOf, refuse } from './errors.ts'
import type { ArgusModules } from './module.ts'
import type { ModuleRecord } from './resolve.ts'
import { withTimeout } from './timeout.ts'
import { validator } from './validate.ts'

type Plugin = (app: FastifyInstance, settings: Record<string, unknown>) => unknown

// A failure whose message is already the whole reason.
class Reason extends Error {}

// Imports and starts each module in order, each as a plugin in its own scope under /api/<name>.
// Sets each ordered record's state to 'running' or 'failed' (with error); never throws.
// Logs every record once, when its state is settled: the ones settled before (disabled, or failed while resolving)
// first. A module that fails later, in an onReady hook, gets one more line then, since its first said running.
export async function startModules(
  app: FastifyInstance,
  records: ModuleRecord[],
  order: string[],
  opts: { timeoutMs: number; settings: (name: string) => Record<string, unknown> },
): Promise<void> {
  const apis = new Map<string, object>()
  const pending = new Map(records.filter((r) => r.claimed && r.state === 'pending').map((r) => [r.name, r]))

  const logState = (record: ModuleRecord): void => {
    const fields = {
      module: record.name,
      state: record.state,
      ...(record.error !== undefined && { error: record.error }),
    }
    // The message is one of a few fixed texts; the module's name is the field.
    if (record.state === 'failed') app.log.error(fields, 'module failed')
    else app.log.info(fields, `module ${record.state}`)
  }
  const fail = (record: ModuleRecord, error: string): void => {
    record.state = 'failed'
    record.error = error
    logState(record)
  }
  // A module that does not start still owns its prefix: every path under it answers 503. Fastify's router does the
  // matching, through a not-found handler on that prefix. Two folders may claim one name; the first answers for it.
  const closedOff = new Set<string>()
  const closeOff = async (record: ModuleRecord): Promise<void> => {
    if (!record.claimed || closedOff.has(record.name)) return
    closedOff.add(record.name)
    await app.register(
      async (scope) => {
        scope.setNotFoundHandler((_request, reply) => closed(reply, record))
      },
      { prefix: `/api/${record.name}` },
    )
  }
  for (const record of records) {
    if (record.state === 'pending') continue
    logState(record)
    await closeOff(record)
  }

  for (const name of order) {
    const record = pending.get(name)
    if (record === undefined) continue
    const { entry } = record
    if (entry === null) continue

    const notRunning = record.needs.modules.find((m) => pending.get(m)?.state !== 'running')
    if (notRunning !== undefined) {
      fail(record, `needs module "${notRunning}", which failed`)
      await closeOff(record)
      continue
    }

    let plugin: Plugin
    let settings: Record<string, unknown>
    try {
      const mod: unknown = await bounded(import(pathToFileURL(entry).href), opts.timeoutMs)
      settings = checkSettings(record, mod, opts.settings(record.name))
      const exported: unknown = typeof mod === 'object' && mod !== null && 'default' in mod ? mod.default : undefined
      if (typeof exported !== 'function') throw new Reason('default export is not a function')
      // A third parameter is Fastify's `done`, which the loader never passes.
      if (exported.length >= 3) {
        throw new Reason(
          'default export must be an async function (app, settings); callback-style plugins are not supported',
        )
      }
      // A module's code is untyped here: the two checks above are all the loader can know of it.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      plugin = exported as Plugin
    } catch (err) {
      fail(record, reasonOf(err, 'import failed'))
      await closeOff(record)
      continue
    }

    // Object.create returns any; the null prototype keeps a module named "constructor" from finding Object's.
    // oxlint-disable-next-line typescript/no-unsafe-assignment
    const view: Record<string, object> = Object.create(null)
    for (const need of record.needs.modules) {
      const api = apis.get(need)
      if (api !== undefined) view[need] = api
    }
    Object.freeze(view)

    await app.register(
      async (scope) => {
        // The types list every module's API; the view holds only the declared ones (the known gap of the spec).
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the line above
        scope.decorate('modules', view as unknown as ArgusModules)
        scope.setChildLoggerFactory((logger, bindings, o) => logger.child({ ...bindings, module: record.name }, o))
        scope.log = scope.log.child({ module: record.name })
        // Added before the module's code runs, so it sees every route the module adds: each must say what it does.
        record.loaded = true
        scope.addHook('onRoute', (route) => {
          addEndpoint(record, route)
        })
        // Added before the module's code runs: every route of the module, as the router matched it, is closed unless running.
        scope.addHook('onRequest', async (request, reply) => {
          if (record.state !== 'running') return closed(reply, record)
        })
        guardOnReady(scope, opts.timeoutMs, (err) => {
          if (record.state !== 'failed') fail(record, reasonOf(err, 'start failed'))
        })
        let failure: string | null = null
        let api: object | undefined
        try {
          const returned = await bounded(
            Promise.resolve().then(() => plugin(scope, settings)),
            opts.timeoutMs,
          )
          assertApi(returned)
          api = returned
        } catch (err) {
          failure = reasonOf(err, 'start failed')
        }
        // Registered on failure too: it also receives, and so contains, failures of plugins the module registered inside,
        // including Fastify's plugin timeout for an inner plugin that never finishes.
        scope.after((err) => {
          if (failure !== null || err) {
            fail(
              record,
              failure ?? (isPluginTimeout(err) ? timedOut(opts.timeoutMs) : `start failed: ${messageOf(err)}`),
            )
            // The paths under its prefix that match none of its routes are closed too. A module that set a not-found
            // handler of its own has them covered already: that handler runs behind the hook above.
            try {
              scope.setNotFoundHandler((_request, reply) => closed(reply, record))
            } catch {
              /* its own handler is in place */
            }
          } else {
            if (api !== undefined) apis.set(record.name, api)
            record.state = 'running'
            logState(record)
          }
        })
      },
      { prefix: `/api/${record.name}` },
    )
  }
}

const SCHEMA_PARTS = ['params', 'querystring', 'headers', 'body', 'response'] as const

// Records a route the module added, or refuses one that does not say what it does: thrown from the module's own
// app.get(...), so the module fails with the route named. Fastify adds a HEAD route for each GET; it is not listed.
function addEndpoint(record: ModuleRecord, route: RouteOptions & { routePath: string; prefix: string }): void {
  const methods = Array.isArray(route.method) ? route.method : [route.method]
  // A route at the module's root has the path '' under the prefix: listed as the prefix with its slash, /api/<name>/.
  const url = route.routePath === '' ? `${route.prefix}/` : route.url
  const description = route.schema?.description
  if (typeof description !== 'string' || description.trim() === '') {
    throw new Reason(`route ${methods.join(',')} ${url} has no schema.description: say what every endpoint does`)
  }
  // Untyped module code may give anything here, whatever FastifySchema says.
  const agent: unknown = route.schema?.agent
  if (agent !== undefined && agent !== 'read' && agent !== 'write') {
    throw new Reason(
      `route ${methods.join(',')} ${url} has schema.agent ${JSON.stringify(agent)}: it is "read", "write" or absent`,
    )
  }
  if (agent !== undefined && route.websocket === true) {
    throw new Reason(
      `route ${methods.join(',')} ${url} is a WebSocket and has schema.agent: an agent cannot hold a WebSocket`,
    )
  }
  const schema: Record<string, unknown> = {}
  for (const part of SCHEMA_PARTS) {
    const value: unknown = route.schema?.[part]
    if (value !== undefined) schema[part] = value
  }
  for (const method of methods) {
    const listed = (m: string) => record.endpoints.some((e) => e.method === m && e.url === url)
    if (listed(method) || (method === 'HEAD' && listed('GET'))) continue
    record.endpoints.push({
      method,
      url,
      description: description.trim(),
      websocket: route.websocket === true,
      schema,
      ...(agent !== undefined && { agent }),
    })
  }
}

// The module's settings from the config, checked against the schema it exports as `settings`, with the schema's
// defaults filled in. A module that exports none gets them as they are. The config's own object is not changed.
function checkSettings(record: ModuleRecord, mod: unknown, given: Record<string, unknown>): Record<string, unknown> {
  const schema: unknown = typeof mod === 'object' && mod !== null && 'settings' in mod ? mod.settings : undefined
  if (schema === undefined) return given
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new Reason('export "settings" must be a schema of the settings (TypeBox, or JSON Schema)')
  }
  let problemIn: (value: unknown) => string | null
  try {
    problemIn = validator(schema)
  } catch (err) {
    throw new Reason(`the settings schema is invalid: ${messageOf(err)}`)
  }
  const value = structuredClone(given)
  const problem = problemIn(value)
  if (problem !== null) throw new Reason(`invalid settings: ${problem}`)
  record.settings = schema
  return value
}

// The answer on the prefix of a module that is not running.
function closed(reply: FastifyReply, record: ModuleRecord): FastifyReply {
  if (record.state === 'disabled') {
    return refuse(reply, 503, 'ARGUS_MODULE_DISABLED', `${record.name}: disabled in the config`)
  }
  return refuse(reply, 503, 'ARGUS_MODULE_FAILED', `${record.name}: ${record.error ?? 'not running'}`)
}

// undefined, or a non-null, non-array, non-function object.
function assertApi(api: unknown): asserts api is object | undefined {
  if (api === undefined) return
  const kind =
    api === null ? 'null' : Array.isArray(api) ? 'an array' : typeof api === 'object' ? null : `a ${typeof api}`
  if (kind !== null) throw new Reason(`returned ${kind}; a module returns an object or nothing`)
}

// Wraps every async onReady hook added through the module's scope (or a scope inside it, which inherits the wrapped
// addHook): a throw, a rejection, or a hook that does not finish within ms goes to onError instead of the server's
// boot. A hook that takes parameters (the callback style, which plugins a module registers may use) is passed on as
// it is, so its failure stops the start.
function guardOnReady(scope: FastifyInstance, ms: number, onError: (err: unknown) => void): void {
  // The one signature that covers every hook name; it is only ever called with the scope as `this`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/unbound-method
  const addHook = scope.addHook as unknown as (this: FastifyInstance, name: string, fn: unknown) => FastifyInstance
  const wrapped = function (this: FastifyInstance, name: string, fn: unknown) {
    if (name !== 'onReady' || typeof fn !== 'function' || fn.length !== 0) return addHook.call(this, name, fn)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a function without parameters
    const hook = fn as (this: FastifyInstance) => unknown
    return addHook.call(this, name, async function (this: FastifyInstance) {
      try {
        await bounded(
          Promise.resolve().then(() => hook.call(this)),
          ms,
        )
      } catch (err) {
        onError(err)
      }
    })
  }
  scope.addHook = wrapped
}

// A step of a module's start, given ms.
function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  return withTimeout(promise, ms, () => new Reason(timedOut(ms)))
}

function timedOut(ms: number): string {
  return `did not finish starting within ${ms} ms`
}

// avvio's timeout for a plugin that never finishes; Fastify may hand it on as its own error code.
function isPluginTimeout(err: unknown): boolean {
  const code = codeOf(err)
  return code === 'AVV_ERR_PLUGIN_EXEC_TIMEOUT' || code === 'FST_ERR_PLUGIN_TIMEOUT'
}

// A Reason's message is the whole reason; anything else is prefixed.
function reasonOf(err: unknown, prefix: string): string {
  return err instanceof Reason ? err.message : `${prefix}: ${messageOf(err)}`
}
