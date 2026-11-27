import type { Bytes } from '../bytes'

/** How frames are protected on the wire. */
export interface Codec {
  seal(plain: Bytes): Promise<ArrayBuffer | Bytes>
  open(raw: ArrayBuffer): Promise<Bytes>
}

/** Nearby mode: the DTLS channel already encrypts end to end. */
export const plainCodec: Codec = {
  seal: async (plain) => plain,
  open: async (raw) => new Uint8Array(raw),
}

/** The parts of an RTCDataChannel the transfer logic needs. */
export interface Wire {
  send(data: ArrayBuffer | Bytes): void
  bufferedAmount(): number
  /** Resolves when the send buffer runs low or the channel closes. */
  drain(): Promise<void>
  /** Largest message the peer accepts. */
  maxMessage: number
}

const LOW_WATER = 1024 * 1024

/** RTCDataChannel.send has one overload per type, so a union needs a branch. */
export function sendOn(dc: RTCDataChannel, data: ArrayBuffer | Bytes): void {
  if (data instanceof ArrayBuffer) dc.send(data)
  else dc.send(data)
}

export function wireFor(dc: RTCDataChannel, pc: RTCPeerConnection): Wire {
  dc.bufferedAmountLowThreshold = LOW_WATER
  const limit = pc.sctp?.maxMessageSize ?? 0
  return {
    send: (data) => sendOn(dc, data),
    bufferedAmount: () => dc.bufferedAmount,
    drain: () =>
      new Promise((resolve) => {
        const done = () => {
          dc.removeEventListener('bufferedamountlow', done)
          dc.removeEventListener('close', done)
          resolve()
        }
        dc.addEventListener('bufferedamountlow', done)
        dc.addEventListener('close', done)
      }),
    maxMessage: limit > 0 && Number.isFinite(limit) ? limit : 256 * 1024,
  }
}
