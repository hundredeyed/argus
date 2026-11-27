import fastifyPostgres from '@fastify/postgres'
import fastifyRedis from '@fastify/redis'
import type { FastifyInstance } from 'fastify'
import { Redis } from 'ioredis'
import pg from 'pg'

import type { Config } from './config.ts'
import { StartError, codeOf } from './errors.ts'
import { withTimeout } from './timeout.ts'

const STORE_CONNECT_TIMEOUT_MS = 5000

const DEFAULT_PORT = { postgres: 5432, redis: 6379 }
const MIN_MASKED_SECRET = 4

// "<host>:<port>" of a store URL, the IPv6 host in brackets and defaultPort when the URL names none; null when it is
// not a valid URL. Messages name a store by this alone: no other part of a URL is safe to print.
export function storeAddress(url: string, defaultPort: number): string | null {
  const parsed = parseUrl(url)
  return parsed === null ? null : `${parsed.hostname}:${parsed.port || defaultPort}`
}

function parseUrl(url: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return null
  }
  // A raw "@" outside the user info means the parser ended the authority at a "/", "?" or "#" inside the password and
  // put the rest of it in the host, path, query or fragment. A "%40" is not a raw "@".
  if ([parsed.host, parsed.pathname, parsed.search, parsed.hash].some((part) => part.includes('@'))) return null
  return parsed
}

// The password and password parameters of a valid URL, raw and decoded, of at least MIN_MASKED_SECRET characters
// (masking a shorter one would mangle the text and show where it occurs), longest first.
function secretsOf(url: string): string[] {
  const parsed = parseUrl(url)
  if (parsed === null) return []
  const secrets = new Set([parsed.password, ...parsed.searchParams.getAll('password')])
  // A copy is walked, since the loop adds to the set.
  for (const secret of Array.from(secrets)) {
    try {
      secrets.add(decodeURIComponent(secret))
    } catch {
      /* the raw form is masked */
    }
  }
  return [...secrets].filter((secret) => secret.length >= MIN_MASKED_SECRET).toSorted((a, b) => b.length - a.length)
}

// A driver error may quote the connection string or the password: the URL is shown as its address, the secrets as ***.
function maskReason(reason: string, url: string, address: string): string {
  let masked = reason.replaceAll(url, address).replaceAll(url.trim(), address)
  for (const secret of secretsOf(url)) masked = masked.replaceAll(secret, '***')
  return masked
}

// Each enabled store is probed with its own short-lived client before its plugin is registered: @fastify/postgres
// does not connect at registration, and @fastify/redis retries forever against a closed port. Every failure up to the
// end of the registration is the same one-line StartError.
export async function connectStores(app: FastifyInstance, config: Pick<Config, 'postgres' | 'redis'>): Promise<void> {
  if (config.postgres.enabled) {
    const { url } = config.postgres
    await reach('postgres', url, probePostgres)
    // Without a limit, a query waits without end for a connection when Postgres stops answering or every connection
    // of the pool is in use; with it, that query fails and the request with it.
    await registered(
      'postgres',
      url,
      app.register(fastifyPostgres, { connectionString: url, connectionTimeoutMillis: STORE_CONNECT_TIMEOUT_MS }),
    )
    app.pg.pool.on('error', (err) => {
      logStoreError(app, 'postgres', err)
    })
  }
  if (config.redis.enabled) {
    const { url } = config.redis
    await reach('redis', url, probeRedis)
    // @fastify/redis waits without limit for a client it makes itself, and closing the server then waits forever for
    // that client's QUIT: a Redis gone since the probe would hang the start. So the client is made and connected here,
    // bounded like the probe, and the plugin takes the connected client as it is. The core owns it: its own onClose
    // hook, added before the registration, closes it on every path from here on, also when the registration fails.
    const client = new Redis(url, { lazyConnect: true })
    try {
      await reach('redis', url, () => connectRedis(client))
    } catch (err) {
      client.disconnect()
      throw err
    }
    client.on('error', (err) => {
      logStoreError(app, 'redis', err)
    })
    app.addHook('onClose', () => closeRedis(client))
    await registered('redis', url, app.register(fastifyRedis, { client }))
  }
}

// QUIT when connected, so pending replies arrive first. A client that is reconnecting queues a QUIT behind any command
// waiting for Redis to come back, which could be never, so it is cut instead; one that has ended is left alone.
async function closeRedis(client: Redis): Promise<void> {
  if (client.status === 'end') return
  if (client.status !== 'ready') {
    client.disconnect()
    return
  }
  try {
    await client.quit()
  } catch {
    // A QUIT fails when the connection drops under it, which ends the client: disconnect would only leave a 2 s timer
    // behind. The status read above was 'ready'; the cast lets TypeScript see it may have changed since.
    if ((client.status as Redis['status']) !== 'end') client.disconnect()
  }
}

// A store lost after start is not handled here: calls fail as the client reports them and the clients reconnect on
// their own. Without a listener, a pool error would crash the process and ioredis would print to the console.
// The error is logged as its reason in words, not as { err }: a driver's error object carries fields of its own
// (and an AggregateError an empty message), and no part of a driver error is trusted to be free of the store's URL.
function logStoreError(app: FastifyInstance, store: string, err: unknown): void {
  app.log.error({ store, reason: reasonOf(err) }, 'store error')
}

type Store = keyof typeof DEFAULT_PORT

// The store's host and port, for messages; a StartError when the url is not a valid URL.
function addressOf(store: Store, url: string): string {
  const address = storeAddress(url, DEFAULT_PORT[store])
  if (address === null)
    throw new StartError(
      `${store} is enabled but its url is not a valid URL; write special characters in the password percent-encoded, for example @ as %40`,
    )
  return address
}

function unreachable(store: Store, url: string, address: string, err: unknown): StartError {
  return new StartError(
    `${store} is enabled but cannot be reached at ${address}: ${maskReason(reasonOf(err), url, address)}`,
  )
}

// The store's plugin registration: a failure is reported as an unreachable store, like a failed probe.
async function registered(store: Store, url: string, registration: PromiseLike<unknown>): Promise<void> {
  const address = addressOf(store, url)
  try {
    await registration
  } catch (err) {
    throw unreachable(store, url, address, err)
  }
}

// Runs one step against the store, given STORE_CONNECT_TIMEOUT_MS: a failure, or no answer in time, is the store's
// StartError. The signal is aborted when the step ends, however it ends.
async function reach(
  store: Store,
  url: string,
  run: (url: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const address = addressOf(store, url)
  const controller = new AbortController()
  try {
    await withTimeout(
      run(url, controller.signal),
      STORE_CONNECT_TIMEOUT_MS,
      () => new Error(`no answer within ${STORE_CONNECT_TIMEOUT_MS} ms`),
    )
  } catch (err) {
    throw unreachable(store, url, address, err)
  } finally {
    controller.abort()
  }
}

// The probe closes its client when it ends or when the signal says the time is up.
async function probePostgres(url: string, signal: AbortSignal): Promise<void> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: STORE_CONNECT_TIMEOUT_MS })
  client.on('error', () => {
    // a failure is reported by connect or query
  })
  const close = () => {
    client.end().catch(() => {
      // closing a probe is best effort
    })
  }
  signal.addEventListener('abort', close, { once: true })
  await client.connect()
  await client.query('select 1')
}

async function probeRedis(url: string, signal: AbortSignal): Promise<void> {
  const client = new Redis(url, {
    lazyConnect: true,
    retryStrategy: () => null,
    connectTimeout: STORE_CONNECT_TIMEOUT_MS,
  })
  // A refused connection rejects connect with only "Connection is closed."; the cause comes as an error event.
  let cause: unknown
  client.on('error', (err) => {
    cause ??= err
  })
  // Once the connection has ended, disconnect would only leave a 2 s timer behind.
  signal.addEventListener(
    'abort',
    () => {
      if (client.status !== 'end') client.disconnect()
    },
    { once: true },
  )
  try {
    await client.connect()
    await client.ping()
  } catch (err) {
    throw cause ?? err
  }
}

// Connects the long-lived client the plugin gets. As in probeRedis, the cause of a refused connection comes as an
// error event; the caller disconnects the client when this fails or takes too long.
async function connectRedis(client: Redis): Promise<void> {
  let cause: unknown
  const onError = (err: unknown) => {
    cause ??= err
  }
  client.on('error', onError)
  try {
    await client.connect()
  } catch (err) {
    throw cause ?? err
  } finally {
    client.off('error', onError)
  }
}

// A connection to a name with several addresses fails with an AggregateError whose own message is empty.
function reasonOf(err: unknown): string {
  if (err instanceof AggregateError && err.message === '') return err.errors.map(reasonOf).join('; ')
  if (err instanceof Error) {
    const code = codeOf(err)
    return err.message || (typeof code === 'string' ? code : err.name)
  }
  return String(err)
}
