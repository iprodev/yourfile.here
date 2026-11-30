import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type PairEnd, routeOfPair } from '../src/lib/rtc'

const host = (address?: string): PairEnd => ({ candidateType: 'host', address })
const seen = (address?: string): PairEnd => ({ candidateType: 'prflx', address })
const srflx = (address: string): PairEnd => ({ candidateType: 'srflx', address })
const relay = (address: string): PairEnd => ({ candidateType: 'relay', address })

test('on a phone’s hotspot, the phone’s mobile address is still the local way between devices on one network', () => {
  // An Android phone shares its connection: with the camera allowed, Chrome
  // shows its mobile address (the carriers' shared range, or mobile IPv6), and
  // the device that joined is on the hotspot's own range.
  assert.equal(routeOfPair(host('100.72.14.9'), host('192.168.43.20'), true), 'local')
  assert.equal(routeOfPair(host('100.72.14.9'), seen('192.168.43.20'), true), 'local')
  assert.equal(routeOfPair(seen('100.72.14.9'), host('192.168.43.20'), true), 'local')
  assert.equal(routeOfPair(host('2a02:aa1:1003:5c7e::1'), host('2a02:aa1:1003:9f00:4c3:2bff:fe11:aa20'), true), 'local')
  // An iPhone's hotspot, seen from the phone that joined it: the iPhone hides
  // its addresses, and the checks come from its mobile address, or from
  // the one it uses to reach IPv4 over an IPv6-only network.
  assert.equal(routeOfPair(host('172.20.10.2'), seen('10.151.3.7'), true), 'local')
  assert.equal(routeOfPair(host('172.20.10.2'), seen('192.0.0.4'), true), 'local')
  // Names and hidden addresses count as the devices' own.
  assert.equal(routeOfPair(host('3f1c9a2e-77b0-4b8e-9d5c-0e6f.local'), seen(), true), 'local')
})

test('between devices on one network, a router’s public address, STUN or the relay is not the local way', () => {
  // Out to the router's public address and back in.
  assert.equal(routeOfPair(host('192.168.1.5'), seen('203.0.113.7'), true), 'internet')
  assert.equal(routeOfPair(host('192.168.1.5'), seen('2001:db8:1::7'), true), 'internet')
  assert.equal(routeOfPair(srflx('203.0.113.7'), host('192.168.1.6'), true), 'internet')
  assert.equal(routeOfPair(host('192.168.1.5'), relay('198.51.100.2'), true), 'relay')
})

test('between devices on different networks, the addresses decide, as before', () => {
  assert.equal(routeOfPair(host('192.168.1.5'), host('10.0.0.8')), 'local')
  assert.equal(routeOfPair(host('100.72.14.9'), host('192.168.43.20')), 'internet')
  assert.equal(routeOfPair(host('2a02:aa1:1003:5c7e::1'), host('2a02:aa1:1003:5c7e:4c3::20')), 'local')
  assert.equal(routeOfPair(host('2a02:aa1:1003:5c7e::1'), host('2001:db8:77::20')), 'internet')
  assert.equal(routeOfPair(host('x.local'), host('2001:db8:77::20')), 'internet')
  assert.equal(routeOfPair(host('x.local'), host('192.168.1.6')), 'local')
  assert.equal(routeOfPair(srflx('203.0.113.7'), host('192.168.1.6')), 'internet')
  assert.equal(routeOfPair(relay('198.51.100.2'), host('192.168.1.6')), 'relay')
})
