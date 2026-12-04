// How long the site's ICE servers are kept (src/lib/signaling.ts,
// loadIceServers): a list with the relay for five minutes, one without it
// (turned down for now, or the request failed) only briefly.
import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ICE_RETRY_MS, loadIceServers } from '../src/lib/signaling'

const stun = { urls: ['stun:stun.example:3478'] }
const turn = { urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }

let now = 1_000_000_000_000
Date.now = () => now
let asked = 0
let answer: () => Promise<Response> = () => Promise.reject(new Error('unset'))
globalThis.fetch = (() => {
  asked++
  return answer()
}) as typeof fetch

const json = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body)))
/** A while later: whatever was kept before is old by then. */
const later = () => (now += 60 * 60_000)

test('with the relay: kept for five minutes', async () => {
  later()
  answer = json({ iceServers: [stun, turn], relay: true })
  asked = 0
  assert.deepEqual(await loadIceServers(), [stun, turn])
  now += ICE_RETRY_MS + 1000
  await loadIceServers()
  now += 3 * 60_000
  await loadIceServers()
  assert.equal(asked, 1)
  now += 3 * 60_000
  await loadIceServers()
  assert.equal(asked, 2)
})

test('without the relay, from a site that has one: asked for again soon', async () => {
  later()
  answer = json({ iceServers: [stun], relay: true })
  asked = 0
  assert.deepEqual(await loadIceServers(), [stun])
  await loadIceServers()
  assert.equal(asked, 1)
  now += ICE_RETRY_MS + 1000
  answer = json({ iceServers: [stun, turn], relay: true })
  assert.deepEqual(await loadIceServers(), [stun, turn])
  assert.equal(asked, 2)
})

test('a site without a relay: kept for five minutes', async () => {
  later()
  answer = json({ iceServers: [stun] })
  asked = 0
  await loadIceServers()
  now += ICE_RETRY_MS + 1000
  await loadIceServers()
  assert.equal(asked, 1)
})

test('a request that failed: the fallback, and asked for again soon', async () => {
  later()
  answer = () => Promise.reject(new TypeError('offline'))
  asked = 0
  const fallback = await loadIceServers()
  assert.equal(fallback.length, 1)
  assert.match(String(fallback[0].urls), /^stun:/)
  now += ICE_RETRY_MS + 1000
  answer = json({ iceServers: [stun, turn], relay: true })
  assert.deepEqual(await loadIceServers(), [stun, turn])
  assert.equal(asked, 2)

  // An answer that isn't one (a 502 from the proxy, say): the same.
  later()
  answer = () => Promise.resolve(new Response('bad gateway', { status: 502 }))
  asked = 0
  await loadIceServers()
  now += ICE_RETRY_MS + 1000
  await loadIceServers()
  assert.equal(asked, 2)
})
