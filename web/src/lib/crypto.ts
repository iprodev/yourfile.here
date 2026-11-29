import { type Bytes, fromBase64Url, toBase64Url } from './bytes'

// The link key travels only in the URL fragment (after #), which browsers
// never send to a server. Each connection derives its own AES-GCM key from it
// with a fresh random salt, so nonces are never reused across recipients.

export const LINK_KEY_BYTES = 16
export const SALT_BYTES = 16

export const SENDER_TO_RECEIVER = 1
export const RECEIVER_TO_SENDER = 2
// A transfer's extra lanes (lib/transfer/lanes.ts) each have their own
// direction numbers, so the same session key never meets the same nonce twice.
export const laneSenderToReceiver = (lane: number) => 0x100 + lane
export const laneReceiverToSender = (lane: number) => 0x200 + lane

const INFO = new TextEncoder().encode('yourfile.here/v1 session')

export function newLinkKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(LINK_KEY_BYTES))
}

export function encodeLinkKey(key: Bytes): string {
  return toBase64Url(key)
}

export function decodeLinkKey(text: string): Bytes | null {
  try {
    const key = fromBase64Url(text)
    return key.length === LINK_KEY_BYTES ? key : null
  } catch {
    return null
  }
}

export async function deriveSessionKey(linkKey: Bytes, salt: Bytes): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', linkKey, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: INFO },
    base,
    { name: 'AES-GCM', length: 128 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/**
 * Seals and opens frames in order. Nonce = 4-byte direction + 8-byte counter,
 * so the receiver also rejects anything dropped, replayed or reordered.
 */
export class SecureChannel {
  private sent = 0n
  private received = 0n

  constructor(
    private readonly key: CryptoKey,
    private readonly sendDirection: number,
    private readonly receiveDirection: number,
  ) {}

  seal(plain: Bytes): Promise<ArrayBuffer> {
    const iv = nonce(this.sendDirection, this.sent++)
    return crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, plain)
  }

  async open(sealed: ArrayBuffer): Promise<Bytes> {
    const iv = nonce(this.receiveDirection, this.received++)
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, sealed))
  }
}

function nonce(direction: number, counter: bigint): Bytes {
  const iv = new Uint8Array(12)
  const view = new DataView(iv.buffer)
  view.setUint32(0, direction)
  view.setBigUint64(4, counter)
  return iv
}
