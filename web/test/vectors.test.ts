// Worked examples of the protocol (docs/PROTOCOL.md), made by the app's own
// code and kept in protocol/vectors/. The app's core (app/core) checks itself
// against the same files. This fails when the code no longer makes the same
// bytes: if that's on purpose, change docs/PROTOCOL.md and remake them with
//
//   UPDATE_VECTORS=1 npm run unit
import assert from 'node:assert/strict'
import { createCipheriv, createECDH, hkdfSync } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import {
  RECEIVER_TO_SENDER,
  SENDER_TO_RECEIVER,
  SecureChannel,
  decodeLinkKey,
  deriveSessionKey,
  encodeLinkKey,
  laneReceiverToSender,
  laneSenderToReceiver,
} from '../src/lib/crypto'
import { pairCode, pairCommit, pairId, pairSecret, proofOf } from '../src/lib/nearby/pairing'
import { shortCode } from '../src/lib/nearby/session'
import { Frame, cleanFilePath, decodeAck, decodeOffer, encodeAck, frame, partFrame } from '../src/lib/transfer/protocol'

// npm run unit runs in web/.
const DIR = resolve(process.cwd(), '../protocol/vectors')
const UPDATE = process.env.UPDATE_VECTORS === '1'

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'hex'))
/** Bytes 0, 1, 2, … from a start value: easy to recognise in a dump. */
const counting = (length: number, from = 0) => Uint8Array.from({ length }, (_, i) => (from + i) & 0xff)

function vectors(name: string, made: object): void {
  const path = resolve(DIR, `${name}.json`)
  const text = `${JSON.stringify(made, null, 2)}\n`
  if (UPDATE) {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(path, text)
    return
  }
  let kept: string
  try {
    kept = readFileSync(path, 'utf8')
  } catch {
    assert.fail(`protocol/vectors/${name}.json is missing: UPDATE_VECTORS=1 npm run unit`)
  }
  assert.equal(
    text,
    kept,
    `protocol/vectors/${name}.json no longer matches the code. If the protocol changed on purpose, change docs/PROTOCOL.md and remake it with UPDATE_VECTORS=1 npm run unit`,
  )
}

test('vectors: frames, parts and acknowledgements', () => {
  const salt = counting(16, 0xa0)
  const framesMade = [
    { name: 'Hello', type: Frame.Hello, payload: hex(salt) },
    { name: 'Offer', type: Frame.Offer, payload: hex(new TextEncoder().encode('{"files":[],"text":"hi"}')) },
    { name: 'Chunk', type: Frame.Chunk, payload: hex(counting(8)) },
    { name: 'End', type: Frame.End, payload: '' },
    { name: 'Accept', type: Frame.Accept, payload: '01' },
    { name: 'Done', type: Frame.Done, payload: '' },
    { name: 'Decline', type: Frame.Decline, payload: '' },
    { name: 'Commit', type: Frame.Commit, payload: hex(counting(32, 0x40)) },
    { name: 'Reveal', type: Frame.Reveal, payload: hex(counting(32, 0x80)) },
  ].map((f) => ({ ...f, frame: hex(frame(f.type, f.payload ? bytes(f.payload) : undefined)) }))

  const parts = [0, 1, 300, 0xffffffff].map((seq) => {
    const data = counting(seq % 7)
    return { seq, data: hex(data), frame: hex(partFrame(seq, data)) }
  })

  const acks = [
    { chunks: 0, bytes: 0 },
    { chunks: 16, bytes: 16 * 65536 },
    { chunks: 76_294, bytes: 4_999_999_488, report: { arrived: 5_000_000_000, channels: [] } },
    { chunks: 3, bytes: 196_608, report: { arrived: 400_000, channels: [[0, 12], [3, 5], [7, 1]] } },
  ].map((a) => {
    const payload = encodeAck(a.chunks, a.bytes, a.report as never)
    // What it reads back as, which is what a receiver of it must make of it.
    assert.deepEqual(decodeAck(payload), a)
    return { ...a, payload: hex(payload), frame: hex(frame(Frame.Ack, payload)) }
  })
  // An older receiver's Ack: the report's place is empty. A longer one keeps its first part.
  assert.deepEqual(decodeAck(bytes(acks[3].payload).subarray(0, 12)), { chunks: 3, bytes: 196_608 })

  vectors('frames', { frames: framesMade, parts, acks })
})

test('vectors: offers, and the paths a receiver uses', () => {
  const valid = [
    '{"files":[{"name":"a.txt","size":5,"type":"text/plain","lastModified":1700000000000}]}',
    '{"files":[{"name":"Photos/2026/b.jpg","size":0,"type":"image/jpeg","lastModified":1}],"text":"hej"}',
    '{"files":[],"text":"only a message"}',
    '{"files":[{"name":"../../etc/./passwd","size":1,"type":"","lastModified":2}]}',
    `{"files":[{"name":"x","size":9007199254740991,"type":"${'t'.repeat(140)}","lastModified":3}]}`,
  ].map((json) => ({ json, offer: decodeOffer(new TextEncoder().encode(json)) }))

  const invalid = [
    '{"files":[]}',
    '{"files":[{"name":"a","size":-1,"type":"","lastModified":1}]}',
    '{"files":[{"name":"a","size":1.5,"type":"","lastModified":1}]}',
    '{"files":[{"name":"a","size":1e400,"type":"","lastModified":1}]}',
    '{"files":[{"size":1,"type":"","lastModified":1}]}',
    '{"files":[{"name":"a","size":9007199254740991,"type":"","lastModified":1},{"name":"b","size":1,"type":"","lastModified":1}]}',
    '{"text":"no files list"}',
    'not json',
  ].map((json) => {
    assert.throws(() => decodeOffer(new TextEncoder().encode(json)), json)
    return json
  })

  const paths = [
    'a.txt',
    'Photos/2026/a.jpg',
    '../secret',
    './a/../b/./c',
    '/abs/path',
    'tab\there',
    'back\\slash',
    '...',
    '  spaced  /  name ',
    '',
    `${'d/'.repeat(20)}file`,
    `${'n'.repeat(250)}.bin`,
  ].map((path) => [path, cleanFilePath(path)])

  vectors('offers', { valid, invalid, paths })
})

test('vectors: a link, its session key and sealed frames', async () => {
  const linkKey = counting(16, 0x10)
  const salt = counting(16, 0xa0)
  const info = 'yourfile.here/v1 session'
  // The session key, made independently: what deriveSessionKey must agree with (below).
  const sessionKey = new Uint8Array(hkdfSync('sha256', linkKey, salt, info, 16))
  const key = await deriveSessionKey(linkKey, salt)

  const directions = [
    { name: 'sender to receiver', direction: SENDER_TO_RECEIVER },
    { name: 'receiver to sender', direction: RECEIVER_TO_SENDER },
    { name: 'lane 1, sender to receiver', direction: laneSenderToReceiver(1) },
    { name: 'lane 7, receiver to sender', direction: laneReceiverToSender(7) },
  ]
  const sealed = []
  for (const { name, direction } of directions) {
    const channel = new SecureChannel(key, direction, 0)
    const frames = []
    for (const [counter, plain] of [frame(Frame.End), frame(Frame.Accept, bytes('01')), partFrame(2, counting(20))].entries()) {
      const out = new Uint8Array(await channel.seal(plain))
      // AES-128-GCM, nonce [u32 direction][u64 counter], no associated data.
      const nonce = Buffer.alloc(12)
      nonce.writeUInt32BE(direction, 0)
      nonce.writeBigUInt64BE(BigInt(counter), 4)
      const cipher = createCipheriv('aes-128-gcm', sessionKey, nonce)
      const expected = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      assert.equal(hex(out), expected.toString('hex'))
      frames.push({ counter, nonce: nonce.toString('hex'), plain: hex(plain), sealed: hex(out) })
    }
    sealed.push({ name, direction, frames })
  }
  // And it opens on the other side, in order only.
  const receiver = new SecureChannel(key, 0, SENDER_TO_RECEIVER)
  assert.equal(hex(await receiver.open(bytes(sealed[0].frames[0].sealed).buffer)), sealed[0].frames[0].plain)
  await assert.rejects(receiver.open(bytes(sealed[0].frames[2].sealed).buffer))

  const code = 'a8d6w'
  const encoded = encodeLinkKey(linkKey)
  assert.deepEqual(decodeLinkKey(encoded), linkKey)
  for (const wrong of ['', 'abc', encodeLinkKey(counting(15)), encodeLinkKey(counting(17))]) assert.equal(decodeLinkKey(wrong), null)
  const link = { url: `https://yourfile.here/${code}#${encoded}`, code, key: hex(linkKey) }

  vectors('link', { link, salt: hex(salt), info, sessionKey: hex(sessionKey), sealed })
})

test('vectors: the short code nearby screens compare', async () => {
  const fp = (from: number) =>
    `sha-256 ${[...counting(32, from)].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':')}`
  const cases = []
  for (const [a, b, n, m] of [
    [0x00, 0x20, 0x40, 0x60],
    [0x20, 0x00, 0x40, 0x60],
    [0x00, 0x20, 0x60, 0x40],
    [0x11, 0x22, 0x33, 0x44],
  ]) {
    const [fpOfferer, fpAnswerer, nOfferer, nAnswerer] = [fp(a), fp(b), counting(32, n), counting(32, m)]
    cases.push({
      fpOfferer,
      fpAnswerer,
      nOfferer: hex(nOfferer),
      nAnswerer: hex(nAnswerer),
      commitOfferer: hex(new Uint8Array(await crypto.subtle.digest('SHA-256', nOfferer))),
      code: await shortCode(fpOfferer, fpAnswerer, nOfferer, nAnswerer),
    })
  }
  // Swapping who offered changes the code: each side must put the offerer first.
  assert.notEqual(cases[0].code, cases[1].code)
  vectors('sas', { cases })
})

test('vectors: pairing, and the proof a paired sender gives', async () => {
  const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
  // Fixed keys, made with Node's own P-256, and imported as WebCrypto keys.
  const keyOf = async (d: Uint8Array) => {
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(d)
    const pub = new Uint8Array(ecdh.getPublicKey())
    const jwk = { kty: 'EC', crv: 'P-256', d: b64url(d), x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)) }
    const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
    return { d, pub, privateKey }
  }
  const owner = await keyOf(counting(32, 0x01))
  const joiner = await keyOf(counting(32, 0x21))
  const [ownerNonce, joinerNonce] = [counting(32, 0x41), counting(32, 0x61)]
  const secret = await pairSecret(owner.privateKey, joiner.pub, owner.pub, joiner.pub, ownerNonce, joinerNonce)
  // Both sides end with the same secret.
  assert.deepEqual(secret, await pairSecret(joiner.privateKey, owner.pub, owner.pub, joiner.pub, ownerNonce, joinerNonce))
  const fp = (from: number) =>
    `sha-256 ${[...counting(32, from)].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':')}`
  const [fpOfferer, fpAnswerer, nOfferer, nAnswerer] = [fp(0x00), fp(0x20), counting(32, 0x40), counting(32, 0x60)]
  const code = await pairCode(owner.pub, joiner.pub, ownerNonce, joinerNonce)
  // Swapping who showed the pairing code changes the code.
  assert.notEqual(code, await pairCode(joiner.pub, owner.pub, joinerNonce, ownerNonce))
  vectors('pairing', {
    ownerPrivate: hex(owner.d),
    ownerKey: hex(owner.pub),
    ownerNonce: hex(ownerNonce),
    joinerPrivate: hex(joiner.d),
    joinerKey: hex(joiner.pub),
    joinerNonce: hex(joinerNonce),
    ownerCommit: hex(await pairCommit(owner.pub, ownerNonce)),
    code,
    secret: hex(secret),
    id: await pairId(secret),
    proof: {
      fpOfferer,
      fpAnswerer,
      nOfferer: hex(nOfferer),
      nAnswerer: hex(nAnswerer),
      mac: hex(await proofOf(secret, fpOfferer, fpAnswerer, nOfferer, nAnswerer)),
    },
  })
})
