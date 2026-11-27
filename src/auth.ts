import crypto from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

const TOKEN_PROTOCOL_PREFIX = 'argus-token.'

export type Access = { ok: true } | { ok: false; message: string }

const REFUSED: Access = { ok: false, message: 'missing or wrong token' }
const BEARER = /^Bearer[ \t]+(\S+)$/i

// upgrade: whether the request is a real WebSocket upgrade, as the caller knows it. Only then may the token come as a
// subprotocol entry; the Upgrade header alone proves nothing, since any plain request can send it.
export function checkAccess(headers: IncomingHttpHeaders, token: string, upgrade: boolean): Access {
  const bearer = headers.authorization?.match(BEARER)?.[1]
  if (bearer !== undefined && sameToken(bearer, token)) return { ok: true }

  if (!upgrade) return REFUSED
  const protocols = parseProtocols(headers['sec-websocket-protocol'])
  const entry = protocols.find((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX))
  if (entry === undefined) return REFUSED
  if (!protocols.some((p) => !p.startsWith(TOKEN_PROTOCOL_PREFIX))) {
    return {
      ok: false,
      message: `the ${TOKEN_PROTOCOL_PREFIX} protocol is never selected; offer one more protocol alongside it`,
    }
  }
  return sameToken(entry.slice(TOKEN_PROTOCOL_PREFIX.length), token) ? { ok: true } : REFUSED
}

export function selectProtocol(protocols: Set<string>): string | false {
  for (const p of protocols) {
    if (!p.startsWith(TOKEN_PROTOCOL_PREFIX)) return p
  }
  return false
}

function parseProtocols(header: string | undefined): string[] {
  if (header === undefined) return []
  return header
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '')
}

// Digests first, so both sides have equal length and the comparison leaks nothing about it.
function sameToken(given: string, token: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest()
  const b = crypto.createHash('sha256').update(token).digest()
  return crypto.timingSafeEqual(a, b)
}
