// A stand-in for the live site's front door (Cloudflare, then nginx), for
// what matters to how a link ends: it passes everything through, except the
// close frame a browser sends when it ends a WebSocket (its goodbye), and a
// socket that ends on one side is cut on the other, without one. That's what
// the server saw on the live site when a sender closed its tab.
//
//   const door = await frontDoor('http://127.0.0.1:8080')
//   door.origin          // http://127.0.0.1:<port>, to open pages at
//   door.cut('role=sender')   // cuts the WebSockets whose address has this in it, as a dropped connection does
//   door.mute('role=sender')  // from now on, passes nothing those send
//   await door.close()
import net from 'node:net'

const CLOSE = 0x8

export async function frontDoor(base) {
  const target = new URL(base)
  if (target.protocol !== 'http:') throw new Error(`frontDoor needs an http:// server, not ${base}`)
  const sockets = new Set()
  const webSockets = new Map() // client socket -> the request line
  const muted = new Set() // client sockets whose frames go nowhere

  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 80), target.hostname)
    sockets.add(client)
    sockets.add(upstream)
    let head = Buffer.alloc(0)
    let frames = null // after a WebSocket handshake: what's left of a frame
    const cut = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
      webSockets.delete(client)
      muted.delete(client)
    }
    client.on('error', cut)
    upstream.on('error', cut)
    client.on('close', cut)
    upstream.on('close', cut)
    upstream.on('data', (data) => client.write(data))

    client.on('data', (data) => {
      if (frames !== null) {
        if (muted.has(client)) return
        frames = Buffer.concat([frames, data])
        frames = forwardFrames(frames, upstream)
        return
      }
      head = Buffer.concat([head, data])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      const headers = head.subarray(0, end + 4)
      const rest = head.subarray(end + 4)
      upstream.write(headers)
      const text = headers.toString('latin1')
      if (/^upgrade:\s*websocket/im.test(text)) {
        webSockets.set(client, text.split('\r\n')[0])
        frames = forwardFrames(rest, upstream)
      } else {
        // Plain HTTP: the rest of this connection passes as it is.
        upstream.write(rest)
        client.removeAllListeners('data')
        client.on('data', (more) => upstream.write(more))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    /** How many open WebSockets have `match` in their request line. */
    open(match) {
      return [...webSockets.values()].filter((line) => line.includes(match)).length
    },
    /** Passes on nothing more from the WebSockets whose request line contains `match`; returns how many. */
    mute(match) {
      let n = 0
      for (const [client, line] of webSockets) {
        if (line.includes(match)) {
          muted.add(client)
          n++
        }
      }
      return n
    },
    /** Cuts every WebSocket whose request line contains `match`; returns how many. */
    cut(match) {
      let n = 0
      for (const [client, line] of webSockets) {
        if (line.includes(match)) {
          client.destroy()
          n++
        }
      }
      return n
    },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** Passes on the complete frames in `buffer` but close frames; returns what's left of an incomplete one. */
function forwardFrames(buffer, upstream) {
  let at = 0
  for (;;) {
    if (buffer.length - at < 2) break
    const opcode = buffer[at] & 0x0f
    const masked = (buffer[at + 1] & 0x80) !== 0
    let length = buffer[at + 1] & 0x7f
    let header = 2
    if (length === 126) {
      if (buffer.length - at < 4) break
      length = buffer.readUInt16BE(at + 2)
      header = 4
    } else if (length === 127) {
      if (buffer.length - at < 10) break
      length = Number(buffer.readBigUInt64BE(at + 2))
      header = 10
    }
    if (masked) header += 4
    if (buffer.length - at < header + length) break
    if (opcode !== CLOSE) upstream.write(buffer.subarray(at, at + header + length))
    at += header + length
  }
  return buffer.subarray(at)
}
