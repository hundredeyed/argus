import assert from 'node:assert/strict'
import type { IncomingHttpHeaders } from 'node:http'
import { test } from 'node:test'

import { checkAccess, selectProtocol } from '../src/auth.ts'

const T = 'a'.repeat(64)
const ok = (h: IncomingHttpHeaders, upgrade = false) => {
  assert.deepEqual(checkAccess(h, T, upgrade), { ok: true })
}
const no = (h: IncomingHttpHeaders, upgrade = false) => {
  assert.equal(checkAccess(h, T, upgrade).ok, false)
}

test('bearer header, on a plain request and on an upgrade', () => {
  for (const upgrade of [false, true]) {
    ok({ authorization: `Bearer ${T}` }, upgrade)
    ok({ authorization: `bearer ${T}` }, upgrade)
    ok({ authorization: `BEARER   ${T}` }, upgrade)
    no({}, upgrade)
    no({ authorization: T }, upgrade)
    no({ authorization: 'Bearer' }, upgrade)
    no({ authorization: 'Bearer ' }, upgrade)
    no({ authorization: `Bearer ${T}x` }, upgrade)
    no({ authorization: 'Bearer short' }, upgrade)
    no({ authorization: `Basic ${T}` }, upgrade)
  }
})

test('a refusal says missing or wrong token', () => {
  assert.deepEqual(checkAccess({}, T, false), { ok: false, message: 'missing or wrong token' })
})

test('subprotocol token only on a WebSocket upgrade, and only with a second protocol', () => {
  ok({ 'sec-websocket-protocol': `argus, argus-token.${T}` }, true)
  ok({ 'sec-websocket-protocol': `argus-token.${T},chat` }, true)
  no({ 'sec-websocket-protocol': `argus, argus-token.${T}x` }, true)
  const alone = checkAccess({ 'sec-websocket-protocol': `argus-token.${T}` }, T, true)
  assert.equal(alone.ok, false)
  assert.match(alone.message, /offer one more protocol/)
  const twoTokens = checkAccess({ 'sec-websocket-protocol': `argus-token.${T}, argus-token.x` }, T, true)
  assert.equal(twoTokens.ok, false)
  assert.match(twoTokens.message, /offer one more protocol/)
})

test('on a plain request the subprotocol token is ignored, whatever the Upgrade header says', () => {
  const offered = { 'sec-websocket-protocol': `argus, argus-token.${T}` }
  for (const extra of [{}, { upgrade: 'websocket' }, { upgrade: 'websocket', connection: 'Upgrade' }]) {
    assert.deepEqual(checkAccess({ ...offered, ...extra }, T, false), { ok: false, message: 'missing or wrong token' })
  }
  // The caller's verdict decides, not the header: an upgrade without an Upgrade header still takes the token entry.
  ok(offered, true)
})

test('selectProtocol never selects the token entry', () => {
  assert.equal(selectProtocol(new Set([`argus-token.${T}`, 'argus', 'chat'])), 'argus')
  assert.equal(selectProtocol(new Set([`argus-token.${T}`])), false)
  assert.equal(selectProtocol(new Set()), false)
})
