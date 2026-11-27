import type { Bytes } from './bytes'

/**
 * Data channel frames. Every frame after Hello is sealed with SecureChannel.
 *
 * sender → receiver: Hello(salt, in the clear) · Meta(json) · Chunk(bytes)… · End
 * receiver → sender: Ready · Ack(uint32 chunks written)… · Done
 */
export const Frame = {
  Hello: 0x00,
  Meta: 0x01,
  Chunk: 0x02,
  End: 0x03,
  Ready: 0x10,
  Ack: 0x11,
  Done: 0x12,
} as const

export interface FileMeta {
  name: string
  size: number
  type: string
  lastModified: number
}

/** Plaintext chunk size; trimmed further if the peer's SCTP limit is smaller. */
export const CHUNK_BYTES = 64 * 1024
/** The receiver acknowledges after writing this many chunks. */
export const ACK_EVERY = 16
/** The sender pauses when this many chunks are unacknowledged (≈16 MB). */
export const WINDOW_CHUNKS = 256

export function frame(type: number, payload?: Uint8Array): Bytes {
  const out = new Uint8Array(1 + (payload?.length ?? 0))
  out[0] = type
  if (payload) out.set(payload, 1)
  return out
}

export function uint32(n: number): Bytes {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

export function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset)
}

export function encodeJSON(value: unknown): Bytes {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function decodeMeta(bytes: Uint8Array): FileMeta {
  const raw = JSON.parse(new TextDecoder().decode(bytes))
  if (typeof raw?.name !== 'string' || typeof raw?.size !== 'number' || raw.size < 0) {
    throw new Error('bad metadata')
  }
  return {
    name: raw.name.slice(0, 255) || 'file',
    size: raw.size,
    type: typeof raw.type === 'string' ? raw.type : '',
    lastModified: typeof raw.lastModified === 'number' ? raw.lastModified : Date.now(),
  }
}
