import { type Bytes, fromBase64Url, toBase64Url } from '../bytes'
import { SerialQueue } from '../signaling'

/**
 * Pairing two devices so that the server doesn't know what pairs them
 * (docs/PROTOCOL.md, "Pairing"). The server only brings the two together, by
 * the code one shows and the other types; through it they agree on a secret
 * with ECDH (P-256), and both screens show a six-digit code made from what
 * each sent. The device that showed the code commits to its key and nonce
 * before seeing the other's, so nobody in the middle can choose what both
 * screens show: one that put itself between them has one chance in a million
 * that the two codes match. People compare them and confirm on both. The
 * secret stays on the two devices; the server sees only an id made from it,
 * and a transfer from a paired device proves it knows the secret (proofOf)
 * before it's taken without asking.
 */

export const PAIR_NONCE_BYTES = 32
/** A P-256 public key as SEC1 writes it uncompressed: 0x04, then x and y. */
const PAIR_KEY_BYTES = 65
/** Long enough to compare two codes and tap on both devices. */
const PAIR_TIMEOUT_MS = 3 * 60_000

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const

export interface PairKeys {
  privateKey: CryptoKey
  /** Uncompressed, 65 bytes. */
  publicKey: Bytes
}

export async function newPairKeys(): Promise<PairKeys> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits'])
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
}

/** What the device that showed the code commits to first: SHA-256(its key ‖ its nonce). */
export function pairCommit(publicKey: Bytes, nonce: Bytes): Promise<Bytes> {
  return sha256(concat(publicKey, nonce))
}

/**
 * The code both screens show: from both keys and both nonces, those of the
 * device that showed the pairing code first, as "123 456".
 */
export async function pairCode(ownerKey: Bytes, joinerKey: Bytes, ownerNonce: Bytes, joinerNonce: Bytes): Promise<string> {
  const digest = await sha256(concat(text('yourfile.here/pair-code/v1|'), ownerKey, joinerKey, ownerNonce, joinerNonce))
  const digits = (new DataView(digest.buffer).getUint32(0) % 1_000_000).toString().padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

/**
 * The secret the two devices end with: HKDF-SHA256 of their ECDH secret, salted
 * with what they exchanged (owner's key, joiner's key, owner's nonce, joiner's).
 */
export async function pairSecret(
  privateKey: CryptoKey,
  theirKey: Bytes,
  ownerKey: Bytes,
  joinerKey: Bytes,
  ownerNonce: Bytes,
  joinerNonce: Bytes,
): Promise<Bytes> {
  const them = await crypto.subtle.importKey('raw', theirKey, ECDH, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: them }, privateKey, 256))
  const salt = await sha256(concat(ownerKey, joinerKey, ownerNonce, joinerNonce))
  return hkdf(shared, salt, 'yourfile.here/pair/v1 secret')
}

/** The id the server knows a pairing by (in pairKeys): made from the secret, which it can't be turned back into. */
export async function pairId(secret: Bytes): Promise<string> {
  return hex(await hkdf(secret, new Uint8Array(0), 'yourfile.here/pair/v1 id'))
}

/**
 * What a sender proves it's the paired device with, in a transfer (the Proof
 * frame): an HMAC with the pairing's secret of the same things the short code
 * is made from, so it holds for this connection alone.
 */
export async function proofOf(secret: Bytes, fpOfferer: string, fpAnswerer: string, nOfferer: Bytes, nAnswerer: Bytes): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const message = concat(text(`yourfile.here/paired/v1|${fpOfferer}|${fpAnswerer}|`), nOfferer, nAnswerer)
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message))
}

/** A pairing's id and secret as they're kept: 64 hex digits, and base64url. */
export interface PairedSecret {
  key: string
  secret: string
}

/** The secret of a pairing kept as a string, or null if it isn't one. */
export function secretBytes(secret: string | undefined): Bytes | null {
  if (!secret) return null
  try {
    const bytes = fromBase64Url(secret)
    return bytes.length === 32 ? bytes : null
  } catch {
    return null
  }
}

/** What two devices pairing send each other, through the server. */
export type PairMessage =
  | { pair: 'commit'; commit: string }
  | { pair: 'key'; key: string; nonce: string }
  | { pair: 'confirm' }
  | { pair: 'cancel' }

interface Handlers {
  send(message: PairMessage): void
  /** Both screens show this code now, to compare. */
  onCode(code: string): void
  /** Both sides confirmed: keep this. */
  onPaired(paired: PairedSecret): void
  /** Over without pairing: the other device cancelled, or something didn't add up (or took too long). */
  onEnd(why: 'cancelled' | 'failed'): void
}

/**
 * One side of pairing with the device the server matched this one with. The
 * owner showed the pairing code; the joiner typed it.
 */
export class PairingSession {
  private readonly queue = new SerialQueue()
  private readonly nonce = crypto.getRandomValues(new Uint8Array(PAIR_NONCE_BYTES))
  private keys: PairKeys | null = null
  private theirCommit: Bytes | null = null
  private sentKey = false
  private secret: Bytes | null = null
  private code: string | null = null
  private confirmedHere = false
  private confirmedThere = false
  private over = false
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(
    readonly role: 'owner' | 'joiner',
    private readonly handlers: Handlers,
  ) {
    this.timer = setTimeout(() => this.end('failed', true), PAIR_TIMEOUT_MS)
    this.queue.push(async () => {
      this.keys = await newPairKeys()
      if (role === 'owner') this.send({ pair: 'commit', commit: toBase64Url(await pairCommit(this.keys.publicKey, this.nonce)) })
    })
  }

  /** A message from the other device. */
  handle(message: unknown): void {
    this.queue.push(() => this.receive(message))
  }

  /** The person here compared the codes and they match. */
  confirm(): void {
    if (!this.code || this.over || this.confirmedHere) return
    this.confirmedHere = true
    this.send({ pair: 'confirm' })
    this.finish()
  }

  /** Stops here, and tells the other device. */
  cancel(): void {
    if (this.over) return
    this.send({ pair: 'cancel' })
    this.stop()
  }

  private async receive(message: unknown): Promise<void> {
    if (this.over || !this.keys || typeof message !== 'object' || message === null) return
    const m = message as Record<string, unknown>
    if (m.pair === 'cancel') return this.end('cancelled')
    if (m.pair === 'confirm') {
      if (!this.code) return this.end('failed', true)
      this.confirmedThere = true
      return this.finish()
    }
    const keys = this.keys
    try {
      if (m.pair === 'commit' && this.role === 'joiner' && !this.theirCommit && typeof m.commit === 'string') {
        const commit = fromBase64Url(m.commit)
        if (commit.length !== 32) return this.end('failed', true)
        this.theirCommit = commit
        this.sendKey(keys)
        return
      }
      if (m.pair === 'key' && !this.code && typeof m.key === 'string' && typeof m.nonce === 'string') {
        const theirKey = fromBase64Url(m.key)
        const theirNonce = fromBase64Url(m.nonce)
        if (theirKey.length !== PAIR_KEY_BYTES || theirKey[0] !== 4 || theirNonce.length !== PAIR_NONCE_BYTES) {
          return this.end('failed', true)
        }
        if (this.role === 'owner') {
          // The joiner's key, in answer to this side's commitment: now this side's own.
          this.sendKey(keys)
        } else {
          // The owner's, which has to be what it committed to.
          if (!this.sentKey || !this.theirCommit) return this.end('failed', true)
          if (!equal(await pairCommit(theirKey, theirNonce), this.theirCommit)) return this.end('failed', true)
        }
        const owner = this.role === 'owner'
        const [ownerKey, joinerKey] = owner ? [keys.publicKey, theirKey] : [theirKey, keys.publicKey]
        const [ownerNonce, joinerNonce] = owner ? [this.nonce, theirNonce] : [theirNonce, this.nonce]
        this.secret = await pairSecret(keys.privateKey, theirKey, ownerKey, joinerKey, ownerNonce, joinerNonce)
        this.code = await pairCode(ownerKey, joinerKey, ownerNonce, joinerNonce)
        if (!this.over) this.handlers.onCode(this.code)
        return
      }
    } catch {
      return this.end('failed', true)
    }
    // Anything else, out of turn: not what a device pairing sends.
    this.end('failed', true)
  }

  private sendKey(keys: PairKeys): void {
    this.sentKey = true
    this.send({ pair: 'key', key: toBase64Url(keys.publicKey), nonce: toBase64Url(this.nonce) })
  }

  private finish(): void {
    if (!this.confirmedHere || !this.confirmedThere || !this.secret || this.over) return
    const secret = this.secret
    this.stop()
    void pairId(secret).then((key) => this.handlers.onPaired({ key, secret: toBase64Url(secret) }))
  }

  /**
   * Over without pairing, as the handlers hear (onEnd): also when the other
   * device left, or this one lost the server. `tell`: say so to the other.
   */
  end(why: 'cancelled' | 'failed', tell = false): void {
    if (this.over) return
    if (tell) this.send({ pair: 'cancel' })
    this.stop()
    this.handlers.onEnd(why)
  }

  private stop(): void {
    this.over = true
    clearTimeout(this.timer)
  }

  private send(message: PairMessage): void {
    if (!this.over) this.handlers.send(message)
  }
}

async function hkdf(ikm: Bytes, salt: Bytes, info: string): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: text(info) }, key, 256))
}

async function sha256(data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

function text(s: string): Bytes {
  return new TextEncoder().encode(s) as Bytes
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function hex(bytes: Bytes): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}
