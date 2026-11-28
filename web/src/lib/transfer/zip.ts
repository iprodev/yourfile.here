// A minimal ZIP writer (stored, no compression) for browsers that can't
// write a folder to disk. Files are kept as Blob parts, so local headers can
// be filled in once each file's CRC is known.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return ~c >>> 0
}

/** Stored ZIP without ZIP64: entries and the whole archive must stay under 4 GiB. */
export const ZIP_LIMIT = 0xffffffff - 64 * 1024 * 1024

interface Entry {
  name: Uint8Array<ArrayBuffer>
  crc: number
  size: number
  offset: number
  time: number
  date: number
}

export class ZipBuilder {
  private readonly parts: BlobPart[] = []
  private readonly entries: Entry[] = []
  private offset = 0
  private current: (Entry & { headerAt: number }) | null = null
  private readonly names = new Set<string>()

  start(name: string, lastModified: number): void {
    const unique = this.unique(name)
    const bytes = new TextEncoder().encode(unique)
    const [time, date] = dosDateTime(lastModified)
    const headerAt = this.parts.push(new Uint8Array(0)) - 1
    this.current = { name: bytes, crc: 0, size: 0, offset: this.offset, time, date, headerAt }
    this.offset += 30 + bytes.length
  }

  write(chunk: Uint8Array<ArrayBuffer>): void {
    const cur = this.current!
    cur.crc = crc32(cur.crc, chunk)
    cur.size += chunk.length
    this.parts.push(chunk)
    this.offset += chunk.length
  }

  end(): void {
    const cur = this.current!
    this.parts[cur.headerAt] = localHeader(cur)
    this.entries.push(cur)
    this.current = null
  }

  /** Adds a whole file whose CRC is already known. The blob itself becomes a part: nothing is copied. */
  add(name: string, lastModified: number, data: Blob, crc: number): void {
    this.start(name, lastModified)
    const cur = this.current!
    cur.crc = crc
    cur.size = data.size
    this.parts.push(data)
    this.offset += data.size
    this.end()
  }

  blob(): Blob {
    const central: BlobPart[] = []
    let size = 0
    for (const e of this.entries) {
      const header = centralHeader(e)
      central.push(header)
      size += header.length
    }
    const end = new Uint8Array(22)
    const v = new DataView(end.buffer)
    v.setUint32(0, 0x06054b50, true)
    v.setUint16(8, this.entries.length, true)
    v.setUint16(10, this.entries.length, true)
    v.setUint32(12, size, true)
    v.setUint32(16, this.offset, true)
    return new Blob([...this.parts, ...central, end], { type: 'application/zip' })
  }

  private unique(name: string): string {
    let candidate = name
    for (let i = 1; this.names.has(candidate.toLowerCase()); i++) candidate = withSuffix(name, i)
    this.names.add(candidate.toLowerCase())
    return candidate
  }
}

export function withSuffix(name: string, n: number): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`
}

function localHeader(e: Entry): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(30 + e.name.length)
  const v = new DataView(out.buffer)
  v.setUint32(0, 0x04034b50, true)
  v.setUint16(4, 20, true) // version needed
  v.setUint16(6, 0x0800, true) // UTF-8 names
  v.setUint16(8, 0, true) // stored
  v.setUint16(10, e.time, true)
  v.setUint16(12, e.date, true)
  v.setUint32(14, e.crc, true)
  v.setUint32(18, e.size, true)
  v.setUint32(22, e.size, true)
  v.setUint16(26, e.name.length, true)
  out.set(e.name, 30)
  return out
}

function centralHeader(e: Entry): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(46 + e.name.length)
  const v = new DataView(out.buffer)
  v.setUint32(0, 0x02014b50, true)
  v.setUint16(4, 20, true) // made by
  v.setUint16(6, 20, true) // needed
  v.setUint16(8, 0x0800, true)
  v.setUint16(10, 0, true)
  v.setUint16(12, e.time, true)
  v.setUint16(14, e.date, true)
  v.setUint32(16, e.crc, true)
  v.setUint32(20, e.size, true)
  v.setUint32(24, e.size, true)
  v.setUint16(28, e.name.length, true)
  v.setUint32(42, e.offset, true)
  out.set(e.name, 46)
  return out
}

function dosDateTime(ms: number): [number, number] {
  const d = new Date(ms)
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107)
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  return [time, date]
}
