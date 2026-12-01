import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type OwnRelay,
  isRelayServer,
  relayAlways,
  relayPolicy,
  isSiteRelay,
  laneRelays,
  parseRelayUrls,
  relayFromLink,
  relayFromText,
  setupLink,
  siteRelays,
  withOwnRelay,
} from '../src/lib/relay'
import { type PairEnd, routeOfPair } from '../src/lib/rtc'

const lan: OwnRelay = { urls: ['turn:192.168.1.10:3478'], username: 'office', credential: 'pässwörd 🔑', use: 'alongside' }
const stun = { urls: 'stun:stun.cloudflare.com:3478' }
const site = { urls: ['turn:turn.yourfile.here:3478?transport=udp'], username: '1700000000:x', credential: 'y' }
const siteLane = { urls: 'turn:turn.yourfile.here:3479?transport=udp', username: '1700000000:x', credential: 'y' }

test('relay addresses: turn: or turns:, with a host, port and transport; one without a scheme gets turn:', () => {
  assert.deepEqual(parseRelayUrls('turn:192.168.1.10:3478'), ['turn:192.168.1.10:3478'])
  assert.deepEqual(parseRelayUrls(' 192.168.1.10:3478 '), ['turn:192.168.1.10:3478'])
  assert.deepEqual(parseRelayUrls('relay.home.lan'), ['turn:relay.home.lan'])
  assert.deepEqual(parseRelayUrls('turns:relay.example.com:5349?transport=tcp'), ['turns:relay.example.com:5349?transport=tcp'])
  assert.deepEqual(parseRelayUrls('turn:[fd00::10]:3478'), ['turn:[fd00::10]:3478'])
  assert.deepEqual(parseRelayUrls('turn:10.0.0.2:3478?transport=udp,\nturn:10.0.0.2:3478?transport=tcp'), [
    'turn:10.0.0.2:3478?transport=udp',
    'turn:10.0.0.2:3478?transport=tcp',
  ])
  for (const bad of ['', '  ', 'stun:10.0.0.2', 'http://10.0.0.2', 'turn:10.0.0.2:99999', 'turn:10.0.0.2?transport=sctp', 'turn:-x-', 'turn:a_b']) {
    assert.equal(parseRelayUrls(bad), null, bad)
  }
  assert.equal(parseRelayUrls('a b c d e'), null, 'at most four')
})

test('this device’s own relay is offered from the start: alongside the site’s, instead of them, or for everything', () => {
  assert.deepEqual(withOwnRelay([stun, site], null), [stun, site])

  const alongside = withOwnRelay([stun, site], lan)
  assert.equal(alongside.length, 3)
  const mine = alongside[2]
  assert.deepEqual(mine, { urls: lan.urls, username: 'office', credential: 'pässwörd 🔑' })
  // A connection holds the site's relays back until it needs one; its own it's given at once.
  assert.deepEqual(
    alongside.filter((s) => !isSiteRelay(s)),
    [stun, mine],
  )
  assert.ok(isRelayServer(mine) && !isSiteRelay(mine) && isSiteRelay(site))
  assert.deepEqual(siteRelays([site], lan), [site])
  assert.equal(laneRelays([siteLane], lan).length, 2)
  assert.deepEqual(relayPolicy(lan), {})

  const instead: OwnRelay = { ...lan, use: 'instead' }
  assert.deepEqual(
    withOwnRelay([stun, site], instead).map((s) => s.urls),
    [stun.urls, lan.urls],
  )
  assert.deepEqual(siteRelays([site], instead), [])
  assert.deepEqual(
    laneRelays([siteLane], instead).map((s) => s.urls),
    [lan.urls],
  )
  assert.deepEqual(laneRelays([siteLane], null), [siteLane])
  assert.deepEqual(relayPolicy(instead), {})

  // Always: only its own, and relay addresses only, so nothing goes directly.
  const always: OwnRelay = { ...lan, use: 'always' }
  assert.deepEqual(
    withOwnRelay([stun, site], always).map((s) => s.urls),
    [stun.urls, lan.urls],
  )
  assert.deepEqual(siteRelays([site], always), [])
  assert.deepEqual(relayPolicy(always), { iceTransportPolicy: 'relay' })
  assert.ok(relayAlways(always) && !relayAlways(instead) && !relayAlways(null))
})

test('a setup link carries the relay after the #, and anything else is turned away', () => {
  const link = setupLink({ ...lan, use: 'always' }, 'https://yourfile.here')
  const url = new URL(link)
  assert.equal(url.pathname, '/')
  assert.equal(url.search, '')
  assert.match(url.hash, /^#device\/relay=[A-Za-z0-9_-]+$/)
  assert.deepEqual(relayFromLink(url.hash), { ...lan, use: 'always' })
  assert.deepEqual(relayFromLink(new URL(setupLink(lan, 'https://yourfile.here')).hash), lan)

  const encode = (data: unknown) => `#device/relay=${Buffer.from(JSON.stringify(data)).toString('base64url')}`
  for (const hash of [
    '#device',
    '#device/relay=',
    '#device/relay=not-base64-json',
    '#about/relay=' + url.hash.split('=')[1],
    encode({ u: ['http://x'], n: 'a', p: 'b' }),
    encode({ u: ['turn:x'], n: '', p: 'b' }),
    encode({ u: ['turn:x'], n: 'a' }),
    encode({ u: 'turn:x', n: 'a', p: 'b' }),
    encode({ u: ['turn:x'], n: 'a'.repeat(300), p: 'b' }),
  ]) {
    assert.equal(relayFromLink(hash), null, hash)
  }
  // A way it doesn't know (a newer app's, say) is the default one.
  assert.equal(relayFromLink(encode({ u: ['turn:x'], n: 'a', p: 'b', m: 'sideways' }))?.use, 'alongside')
})

test('other apps make setup links too (YourTURN, say): the format stays put', () => {
  // docs/ARCHITECTURE.md describes it; changing it breaks their links.
  const relay: OwnRelay = {
    urls: ['turn:192.168.1.10:3478?transport=udp'],
    username: 'office',
    credential: 'open-sesame',
    use: 'always',
  }
  assert.equal(
    setupLink(relay, 'https://yourfile.here'),
    'https://yourfile.here/#device/relay=eyJ1IjpbInR1cm46MTkyLjE2OC4xLjEwOjM0Nzg_dHJhbnNwb3J0PXVkcCJdLCJuIjoib2ZmaWNlIiwicCI6Im9wZW4tc2VzYW1lIiwibSI6ImFsd2F5cyJ9',
  )
  // Without a way, padded, or in plain base64: all fine.
  const json = Buffer.from(JSON.stringify({ u: relay.urls, n: 'office', p: 'open-sesame' }))
  const plain = json.toString('base64')
  assert.match(plain, /[/+=]/)
  for (const encoded of [json.toString('base64url'), plain.replace(/\+/g, '-').replace(/\//g, '_'), plain]) {
    assert.deepEqual(relayFromLink(`#device/relay=${encoded}`), { ...relay, use: 'alongside' }, encoded)
  }
})

test('a whole setup link, scanned or pasted, from any copy of the app', () => {
  const link = setupLink(lan, 'https://yourfile.here')
  assert.deepEqual(relayFromText(link), lan)
  assert.deepEqual(relayFromText(`  ${link}\n`), lan)
  assert.deepEqual(relayFromText(setupLink(lan, 'https://files.example.org')), lan)
  assert.deepEqual(relayFromText(setupLink(lan, 'http://192.168.1.5:8080')), lan)
  const hash = new URL(link).hash
  for (const text of ['', 'turn:192.168.1.10:3478', hash, 'https://yourfile.here/abc123', `ftp://x${hash}`, `javascript:1${hash}`]) {
    assert.equal(relayFromText(text), null, text)
  }
})

test('through this device’s own relay on the devices’ network, the data stays there', () => {
  const relay = (address?: string): PairEnd => ({ candidateType: 'relay', address })
  const host = (address?: string): PairEnd => ({ candidateType: 'host', address })
  const own = ['192.168.1.10']
  // Its relay on the network, between two devices on it: local, from either side.
  assert.equal(routeOfPair(relay('192.168.1.10'), host('192.168.1.31'), true, own), 'local')
  assert.equal(routeOfPair(host('192.168.1.31'), relay('192.168.1.10'), true, own), 'local')
  assert.equal(routeOfPair(relay('192.168.1.10'), relay('192.168.1.10'), true, own), 'local')
  // Any other relay is the relay: the site's, one on a public address, or between devices elsewhere.
  assert.equal(routeOfPair(relay('192.168.1.10'), host('192.168.1.31'), true, []), 'relay')
  assert.equal(routeOfPair(relay('203.0.113.9'), host('192.168.1.31'), true, ['203.0.113.9']), 'relay')
  assert.equal(routeOfPair(relay('192.168.1.10'), host('192.168.1.31'), false, own), 'relay')
  assert.equal(routeOfPair(relay(), host('192.168.1.31'), true, own), 'relay')
})
