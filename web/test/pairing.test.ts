// Pairing two devices end to end (src/lib/nearby/pairing.ts): what each side
// sends goes straight to the other here, the way the server passes it on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fromBase64Url } from '../src/lib/bytes'
import { type PairMessage, type PairedSecret, PairingSession, pairCommit, pairId } from '../src/lib/nearby/pairing'

interface Side {
  session: PairingSession
  code: Promise<string>
  paired: Promise<PairedSecret>
  ended: Promise<'cancelled' | 'failed'>
  sent: PairMessage[]
}

/** One side, whose messages go to `to()` (the other side, or one in the middle). */
function side(role: 'owner' | 'joiner', to: () => PairingSession | null, edit?: (m: PairMessage) => PairMessage): Side {
  let code!: (c: string) => void
  let paired!: (p: PairedSecret) => void
  let ended!: (why: 'cancelled' | 'failed') => void
  const sent: PairMessage[] = []
  const session = new PairingSession(role, {
    send: (message) => {
      sent.push(message)
      // Through the server: a moment later.
      setTimeout(() => to()?.handle(edit ? edit(message) : message), 0)
    },
    onCode: (c) => code(c),
    onPaired: (p) => paired(p),
    onEnd: (why) => ended(why),
  })
  return {
    session,
    sent,
    code: new Promise((r) => (code = r)),
    paired: new Promise((r) => (paired = r)),
    ended: new Promise((r) => (ended = r)),
  }
}

function pair(edit?: { owner?: (m: PairMessage) => PairMessage; joiner?: (m: PairMessage) => PairMessage }) {
  const owner: Side = side('owner', () => joiner.session, edit?.owner)
  const joiner: Side = side('joiner', () => owner.session, edit?.joiner)
  return { owner, joiner }
}

const never = new Promise<never>(() => {})
const soon = () => new Promise((r) => setTimeout(r, 20))

test('pairing: both devices show one code and, once both confirm, keep one secret', async () => {
  const { owner, joiner } = pair()
  const [a, b] = await Promise.all([owner.code, joiner.code])
  assert.match(a, /^\d{3} \d{3}$/)
  assert.equal(a, b)
  // The owner committed to its key before it saw the joiner's.
  assert.deepEqual(
    owner.sent.map((m) => m.pair),
    ['commit', 'key'],
  )
  assert.deepEqual(
    joiner.sent.map((m) => m.pair),
    ['key'],
  )

  owner.session.confirm()
  await soon()
  // One side alone pairs nothing.
  const early = await Promise.race([owner.paired.then(() => 'paired'), soon().then(() => 'waiting')])
  assert.equal(early, 'waiting')
  joiner.session.confirm()

  const [x, y] = await Promise.all([owner.paired, joiner.paired])
  assert.deepEqual(x, y)
  assert.match(x.key, /^[0-9a-f]{64}$/)
  const secret = fromBase64Url(x.secret)
  assert.equal(secret.length, 32)
  // What the server is told is made from the secret, and isn't the secret.
  assert.equal(x.key, await pairId(secret))
  assert.notEqual(x.key, Buffer.from(secret).toString('hex'))
})

test('pairing: one in the middle can’t make both screens show one code', async () => {
  // The server pairs with each device itself (as joiner with the owner, as
  // owner with the joiner), passing on nothing of theirs.
  let realOwner!: Side
  let realJoiner!: Side
  const toOwner = side('joiner', () => realOwner.session)
  const toJoiner = side('owner', () => realJoiner.session)
  realOwner = side('owner', () => toOwner.session)
  realJoiner = side('joiner', () => toJoiner.session)
  const [ownerSees, joinerSees] = await Promise.all([realOwner.code, realJoiner.code])
  assert.notEqual(ownerSees, joinerSees)
  for (const s of [realOwner, realJoiner, toOwner, toJoiner]) s.session.cancel()
})

test('pairing: an owner whose key isn’t what it committed to is turned away', async () => {
  const other = new Uint8Array(32).fill(7)
  const { owner, joiner } = pair({
    // Its key arrives with a nonce it didn't commit to.
    owner: (m) => (m.pair === 'key' ? { ...m, nonce: Buffer.from(other).toString('base64url') } : m),
  })
  assert.equal(await joiner.ended, 'failed')
  // And the owner is told.
  assert.equal(await owner.ended, 'cancelled')
  assert.equal(await Promise.race([joiner.code, soon().then(() => null)]), null)
})

test('pairing: a commitment matches only its own key and nonce', async () => {
  const key = new Uint8Array(65).fill(4)
  const nonce = new Uint8Array(32).fill(1)
  const commit = await pairCommit(key, nonce)
  assert.notDeepEqual(commit, await pairCommit(key, new Uint8Array(32).fill(2)))
})

test('pairing: cancelling on one device ends it on the other', async () => {
  const { owner, joiner } = pair()
  await Promise.all([owner.code, joiner.code])
  joiner.session.cancel()
  assert.equal(await owner.ended, 'cancelled')
  // Confirming after that pairs nothing.
  owner.session.confirm()
  assert.equal(await Promise.race([owner.paired.then(() => 'paired'), soon().then(() => 'over')]), 'over')
})

test('pairing: out of turn, or malformed, is the end of it', async () => {
  // A joiner sent a key before any commitment.
  const owner = side('joiner', () => null)
  owner.session.handle({ pair: 'key', key: 'AAAA', nonce: 'AAAA' })
  assert.equal(await owner.ended, 'failed')
  assert.deepEqual(owner.sent.at(-1), { pair: 'cancel' })

  // A confirmation before there's a code to compare.
  const early = side('owner', () => null)
  early.session.handle({ pair: 'confirm' })
  assert.equal(await early.ended, 'failed')

  // A key of the wrong size.
  const joiner = side('joiner', () => null)
  joiner.session.handle({ pair: 'commit', commit: Buffer.alloc(32).toString('base64url') })
  joiner.session.handle({ pair: 'key', key: Buffer.alloc(33, 4).toString('base64url'), nonce: Buffer.alloc(32).toString('base64url') })
  assert.equal(await joiner.ended, 'failed')

  // Nothing at all, or not an object.
  for (const junk of [null, 'commit', 42]) {
    const s = side('owner', () => null)
    s.session.handle(junk)
    assert.equal(await Promise.race([s.ended, soon().then(() => 'still')]), 'still')
    s.session.cancel()
  }
  await Promise.race([never, soon()])
})
