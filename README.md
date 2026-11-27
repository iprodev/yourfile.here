# yourfile.here

**Your file. Here. Then nowhere.**

Send a file of any size straight from your browser to someone else's. Nothing is uploaded or stored: the file streams over WebRTC from the sender's tab to the recipient's tab, encrypted end to end. The link works while the sender keeps the tab open, and stops working for good when they close it.

```
https://yourfile.here/k9x4#m3Le6eUlBMX1l1a5ZLznQg
                      └┬─┘ └──────────┬─────────┘
                 share code      encryption key (never sent to the server)
```

## How it works

```
 sender tab                     server                      recipient tab
 ──────────                     ──────                      ─────────────
 open /ws?role=sender  ───────▶  room "k9x4"
                                    ◀──────────  open /ws?role=receiver&code=k9x4
 offer / ICE  ◀──── relayed signaling (SDP + ICE only) ────▶  answer / ICE

 ════════════════ WebRTC data channel, browser to browser ════════════════
 Hello(salt) ─▶ Meta ─▶            (sealed with AES-GCM)
                       ◀─ Ready    (proves the recipient holds the key)
 Chunk ─▶ Chunk ─▶ … ─▶ End        ◀─ Ack … ◀─ Done
```

- **Server**: a single Go binary. It serves the web app and a WebSocket endpoint that pairs a sender with recipients by short code and relays WebRTC signaling. It never sees file contents, names, or keys. When the sender's socket closes, the room is deleted and its code is tombstoned for 24 hours, so an old link keeps saying "gone" instead of pointing at someone else's file.
- **Web app**: Vite + React + TypeScript, embedded in the binary at build time.

### Security model

- The sender's browser generates a random 128-bit key and puts it in the URL fragment. Browsers never send the fragment to servers.
- Each recipient connection derives its own AES-GCM key from the link key with HKDF and a fresh random salt, so nonces are never reused across recipients.
- Every frame is sealed with a nonce made of a direction tag and a counter, so a dropped, replayed, or reordered frame fails to decrypt.
- The sender streams nothing until the recipient sends a sealed `Ready` frame, which proves it holds the key. Someone who guesses a share code gets an encrypted file name and nothing else.
- The WebRTC channel is also DTLS-encrypted. The extra layer means a TURN relay, or a compromised signaling server swapping connection details, still only sees ciphertext.
- As with any web app, you trust the server to deliver honest JavaScript. Self-host if that matters to you.

### Flow control

The sender reads the file in 64 KB slices (smaller if the peer's SCTP limit requires it), respects the data channel's buffered amount, and keeps at most 256 chunks (about 16 MB) unacknowledged. The recipient acknowledges every 16 chunks after writing them, so a slow disk slows the sender instead of filling memory.

### Saving on the recipient's side

Chrome and Edge stream straight to a file the user picks (File System Access API), so size is limited only by disk space. Other browsers collect the file in memory and download it at the end. The page warns before files over 2 GB.

## Run it

Requires Go 1.24+ and Node 22+.

```sh
make run          # builds the web app and the server, listens on :8080
```

### Develop

```sh
cd server && go run .        # terminal 1: server on :8080
cd web && npm install && npm run dev   # terminal 2: Vite on :5173, proxies /ws and /api
```

### Test

```sh
make test         # go vet, Go tests with the race detector, TypeScript type-check
make e2e          # two headless Chrome tabs and a real transfer (set CHROME_PATH if needed)
```

The end-to-end test sends a 24 MB random file, checks its SHA-256 on arrival, then checks that a wrong key is refused, a missing key is explained, and the link is gone once the sender's tab closes. Set `FILE_BYTES` to try other sizes.

## Configuration

Flags or environment variables:

| Variable | Flag | Default | Purpose |
| --- | --- | --- | --- |
| `ADDR` | `-addr` | `:8080` | Listen address |
| `CODE_LENGTH` | `-code-length` | `4` | Characters in a share code (31-character alphabet, no 0/o/1/l/i) |
| `ICE_SERVERS` | `-ice-servers` | Cloudflare and Google STUN | JSON array of `RTCIceServer` objects sent to browsers |
| `CLIENT_IP_HEADER` | `-ip-header` | none | Trusted header with the client IP, e.g. `CF-Connecting-IP` |
| `ALLOWED_ORIGINS` | `-origins` | same host only | Extra WebSocket origin patterns, comma-separated |
| `DEBUG` | `-debug` | off | Verbose logging |

Built-in limits: 10,000 open links per server, 20 per IP address, 16 recipients per link, 64 KB per signaling message.

## Deploy

```sh
docker build -t yourfile-here .
docker run -p 8080:8080 -e CLIENT_IP_HEADER=CF-Connecting-IP yourfile-here
```

Behind Cloudflare, enable WebSockets and set `CLIENT_IP_HEADER=CF-Connecting-IP` so per-IP limits see real addresses.

STUN alone connects most people. Recipients behind strict or symmetric NATs need a TURN server; add it through `ICE_SERVERS`:

```sh
ICE_SERVERS='[{"urls":"stun:stun.cloudflare.com:3478"},{"urls":"turn:turn.example.com:3478","username":"user","credential":"secret"}]'
```

`GET /healthz` reports open links and connected recipients.

## Project layout

```
server/          Go server: signaling hub, static file serving, security headers
  hub.go         rooms, codes, tombstones, relay
  public/        build output of web/ (embedded, not committed)
web/
  src/lib/       crypto, framing, signaling, sender and receiver logic
  src/pages/     home (send) and receive screens
  e2e/           headless Chrome transfer test
```

## Roadmap

- Several files in one link (streamed as a zip)
- Streaming downloads in Firefox and Safari through a service worker
- QR code for the link
- Localization, including right-to-left languages

---

© 2026 Hemin Chawroka Yekshava. All rights reserved.
