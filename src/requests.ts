// The last requests the server answered, kept in memory for GET /core/requests: when, what was asked, of which
// module, the status and the time it took. Nothing of the caller, the headers, the query or the bodies, so the token
// is never in an entry; a restart starts empty.

export interface RequestEntry {
  at: string
  method: string
  path: string
  module: string | null
  status: number
  ms: number
}

export interface RequestLog {
  // Keeps an answered request: the URL as asked (the query is cut off here), and how long ago it arrived.
  add(request: { method: string; url: string; status: number; elapsedMs: number }): void
  // Newest first.
  entries(): RequestEntry[]
}

// How many requests are kept: the next one drops the oldest.
const REQUESTS_KEPT = 1000

const MODULE_PATH = /^\/api\/([^/]+)/

export function requestLog(limit = REQUESTS_KEPT): RequestLog {
  // A ring: `next` is where the next entry goes, which is also the oldest once the ring is full.
  const ring: RequestEntry[] = []
  let next = 0
  return {
    add({ method, url, status, elapsedMs }) {
      const [path = ''] = url.split('?')
      const ms = Math.round(elapsedMs * 10) / 10
      ring[next] = {
        at: new Date(Date.now() - elapsedMs).toISOString(),
        method,
        path,
        // Read off the path, whether or not such a module is loaded.
        module: MODULE_PATH.exec(path)?.[1] ?? null,
        status,
        ms,
      }
      next = (next + 1) % limit
    },
    entries() {
      const full = ring.length === limit
      const oldestFirst = full ? [...ring.slice(next), ...ring.slice(0, next)] : ring
      return oldestFirst.toReversed()
    },
  }
}
