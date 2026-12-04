import type { Bytes } from '../bytes'
import { pathOf } from './paths'

/**
 * Data channel frames, shared by both modes.
 *
 * Link mode:   Hello(salt) in the clear, then every frame sealed with AES-GCM.
 * Nearby mode: Commit, Reveal (short-code agreement), then frames in the clear
 *              inside the DTLS-encrypted channel.
 *
 * sender → receiver: Offer(json) · Chunk… · End
 * receiver → sender: Accept | Decline · Ack… · Done
 *
 * A receiver that can put chunks back in order says so in its Accept (flag
 * ACCEPT_PARTS). The sender then sends Part frames instead of Chunk: the
 * same chunk with its number in the transfer first. Parts can also come over
 * a transfer's extra lanes (lanes.ts), so they arrive out of order; Acks
 * still count the chunks written in order, and End means every part has
 * been sent at least once.
 *
 * An Ack is the count of chunks written in order and their bytes, then
 * (from 0.6.3) a report: the bytes that have arrived, written or still
 * waiting for one before them, and how many parts have come on each channel
 * (the main one is 0, lanes by their number). Every channel is ordered, so
 * the sender knows from that count which of the parts it sent on a channel
 * have arrived, and which one the channel is still delivering. An older
 * sender reads the first two and ignores the rest; an older receiver sends
 * no report, and the sender then goes by the first two alone.
 */
export const Frame = {
  Hello: 0x00,
  Offer: 0x01,
  Chunk: 0x02,
  End: 0x03,
  Part: 0x04,
  Accept: 0x10,
  Ack: 0x11,
  Done: 0x12,
  Decline: 0x13,
  Commit: 0x20,
  Reveal: 0x21,
  // A sender paired with the receiver proves it (lib/nearby/pairing.ts, proofOf).
  Proof: 0x22,
} as const

export interface FileEntry {
  /** The file's name, or for a file in a folder its path there: "Photos/2026/a.jpg". */
  name: string
  size: number
  type: string
  lastModified: number
}

export interface Offer {
  files: FileEntry[]
  text?: string
}

/** Plaintext chunk size; trimmed further if the peer's SCTP limit is smaller. */
export const CHUNK_BYTES = 64 * 1024
/** The receiver acknowledges after writing this many chunks. */
export const ACK_EVERY = 16
/** The sender pauses when this many chunks are unacknowledged (about 16 MB). */
export const WINDOW_CHUNKS = 256
/** Accept's first byte: the receiver takes Part frames, on the main channel and on lanes. */
export const ACCEPT_PARTS = 1
export const MAX_FILES = 1000
export const MAX_TEXT_CHARS = 20_000

export function frame(type: number, payload?: Uint8Array): Bytes {
  const out = new Uint8Array(1 + (payload?.length ?? 0))
  out[0] = type
  if (payload) out.set(payload, 1)
  return out
}

/** A Part frame: the chunk's number in the transfer, then the chunk. */
export function partFrame(seq: number, data: Uint8Array): Bytes {
  const out = new Uint8Array(5 + data.length)
  out[0] = Frame.Part
  new DataView(out.buffer).setUint32(1, seq)
  out.set(data, 5)
  return out
}

/** A Part frame's payload (after the type byte). */
export function decodePart(payload: Bytes): { seq: number; data: Bytes } {
  if (payload.length < 4) throw new Error('bad part')
  const seq = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0)
  return { seq, data: payload.subarray(4) }
}

/**
 * What a receiver says beyond what it has written: the bytes that have
 * arrived (written, or waiting for an earlier part), and the parts that have
 * come on each channel, duplicates too: [channel, count].
 */
export interface AckReport {
  arrived: number
  channels: [number, number][]
}

export interface Ack {
  /** Chunks written, in order. */
  chunks: number
  /** Their bytes. */
  bytes: number
  /** Absent from a receiver older than 0.6.3. */
  report?: AckReport
}

/** [u32 chunks][f64 bytes], then the report: [f64 arrived][u8 n], n × [u8 channel][u32 parts]. */
export function encodeAck(chunks: number, bytes: number, report?: AckReport): Bytes {
  const channels = report?.channels.slice(0, 255) ?? []
  const out = new Uint8Array(report ? 21 + channels.length * 5 : 12)
  const view = new DataView(out.buffer)
  view.setUint32(0, chunks)
  view.setFloat64(4, bytes)
  if (report) {
    view.setFloat64(12, report.arrived)
    view.setUint8(20, channels.length)
    channels.forEach(([id, count], i) => {
      view.setUint8(21 + i * 5, id)
      view.setUint32(22 + i * 5, count)
    })
  }
  return out
}

export function decodeAck(payload: Uint8Array): Ack {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const ack: Ack = { chunks: view.getUint32(0), bytes: view.getFloat64(4) }
  if (payload.byteLength >= 21) {
    const n = view.getUint8(20)
    if (payload.byteLength >= 21 + n * 5) {
      const channels: [number, number][] = []
      for (let i = 0; i < n; i++) channels.push([view.getUint8(21 + i * 5), view.getUint32(22 + i * 5)])
      ack.report = { arrived: view.getFloat64(12), channels }
    }
  }
  return ack
}

export function encodeJSON(value: unknown): Bytes {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function entryOf(file: File): FileEntry {
  return { name: pathOf(file), size: file.size, type: file.type, lastModified: file.lastModified }
}

export function decodeOffer(bytes: Uint8Array): Offer {
  const raw = JSON.parse(new TextDecoder().decode(bytes))
  if (!Array.isArray(raw?.files) || raw.files.length > MAX_FILES) throw new Error('bad offer')
  const files: FileEntry[] = raw.files.map((f: Partial<FileEntry>) => {
    // A size is a whole number of bytes: not a fraction, and not 1e400 (which
    // JSON reads as Infinity, and which would never end).
    if (typeof f?.name !== 'string' || !Number.isSafeInteger(f.size) || f.size! < 0) throw new Error('bad file entry')
    return {
      name: cleanFilePath(f.name),
      size: f.size!,
      type: typeof f.type === 'string' ? f.type.slice(0, 128) : '',
      lastModified: Number.isFinite(f.lastModified) ? f.lastModified! : Date.now(),
    }
  })
  if (!Number.isSafeInteger(totalSize(files))) throw new Error('bad offer')
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT_CHARS) : undefined
  if (files.length === 0 && text === undefined) throw new Error('empty offer')
  return text === undefined ? { files } : { files, text }
}

/** Keeps a received name safe to use as a single path segment. */
export function cleanFileName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_')
    .replace(/^\.+$/, '_')
    .trim()
    .slice(0, 200)
  return cleaned || 'file'
}

/** The version of docs/PROTOCOL.md this client speaks. */
export const PROTOCOL_VERSION = 1

/**
 * What this client can do beyond that version's plain form, by name
 * (docs/PROTOCOL.md, "Versions"). Said in nearby's hello and with every
 * session description, so the other device knows before a transfer starts.
 * `retry`: it answers a `retry` offer (an ICE restart to try again for a
 * direct path) whichever side makes it, also the one that answered first.
 * `pair2`: it pairs end to end, and takes a Proof frame from a paired sender
 * (docs/PROTOCOL.md, "Pairing").
 */
export const CAPABILITIES: readonly string[] = ['retry', 'pair2']

/** The capability named `pair2` (see CAPABILITIES). */
export const CAN_PAIR = 'pair2'

/** The capability named `retry` (see CAPABILITIES). */
export const CAN_RETRY = 'retry'

/** What a client says of itself, as it goes in a hello or beside a description. */
export interface Speaks {
  v?: number
  caps?: string[]
}

export function speaks(): Speaks {
  return CAPABILITIES.length ? { v: PROTOCOL_VERSION, caps: [...CAPABILITIES] } : { v: PROTOCOL_VERSION }
}

/** What another client said of itself: one that says nothing speaks version 1, plainly. */
export function spokenBy(said: { v?: unknown; caps?: unknown } | null | undefined): Required<Speaks> {
  const v = typeof said?.v === 'number' && Number.isInteger(said.v) && said.v >= 1 ? said.v : 1
  const caps = Array.isArray(said?.caps) ? said.caps.filter((c): c is string => typeof c === 'string') : []
  return { v, caps }
}

// Folders inside folders, at most.
const MAX_DEPTH = 16

/**
 * Keeps a received path safe: each part a safe name, no "." or ".." to climb
 * out of the folder it's saved in, no empty parts, and not too deep.
 */
export function cleanFilePath(path: string): string {
  const parts = path
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..')
  if (parts.length > MAX_DEPTH) parts.splice(MAX_DEPTH - 1, parts.length - MAX_DEPTH)
  return parts.map(cleanFileName).join('/') || 'file'
}

export function totalSize(files: FileEntry[]): number {
  return files.reduce((sum, f) => sum + f.size, 0)
}
