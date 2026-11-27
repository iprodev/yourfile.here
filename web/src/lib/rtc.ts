import { SerialQueue, type SignalData } from './signaling'

/** An RTCPeerConnection wired to a signaling callback, with ordered signal handling. */
export class PeerLink {
  readonly pc: RTCPeerConnection
  private readonly signals = new SerialQueue()

  constructor(
    iceServers: RTCIceServer[],
    private readonly send: (data: SignalData) => void,
    onFailed: () => void,
  ) {
    this.pc = new RTCPeerConnection({ iceServers })
    this.pc.onicecandidate = (e) => send({ candidate: e.candidate ? e.candidate.toJSON() : null })
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') onFailed()
    }
  }

  async offer(): Promise<void> {
    await this.pc.setLocalDescription(await this.pc.createOffer())
    this.send({ sdp: this.pc.localDescription!.toJSON() })
  }

  handle(data: SignalData): void {
    this.signals.push(async () => {
      if ('sdp' in data) {
        await this.pc.setRemoteDescription(data.sdp)
        if (data.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer())
          this.send({ sdp: this.pc.localDescription!.toJSON() })
        }
      } else if (data.candidate) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {})
      }
    })
  }

  close(): void {
    this.pc.close()
  }
}

/** The DTLS certificate fingerprint from an SDP, e.g. "sha-256 AB:CD:…". */
export function fingerprintOf(sdp: string | undefined): string {
  const match = sdp?.match(/^a=fingerprint:(\S+) (\S+)/im)
  if (!match) throw new Error('no DTLS fingerprint in SDP')
  return `${match[1].toLowerCase()} ${match[2].toUpperCase()}`
}
