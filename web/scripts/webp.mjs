// A WebP picture's width and height, from its header (the help pages give
// their screenshots' sizes, so the page doesn't jump as they load).

/** @param {Buffer} data */
export function webpSize(data) {
  if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP') throw new Error('not a WebP picture')
  const chunk = data.toString('ascii', 12, 16)
  if (chunk === 'VP8X') return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }
  if (chunk === 'VP8 ') return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
  if (chunk === 'VP8L') {
    const bits = data.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
  }
  throw new Error(`a WebP picture with a ${chunk} chunk`)
}
