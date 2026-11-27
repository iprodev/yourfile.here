# yourfile.here

**Your file. Here. Then nowhere.**

Send files of any size straight from your browser to someone else's. Nothing is uploaded or stored: files stream over WebRTC from one tab to another, encrypted end to end. There are two ways to send:

- **By link**: drop files and get a short link. It works while your tab is open and stops working for good when you close it.
- **Nearby**: devices on the same network see each other automatically, like AirDrop. Paired devices and devices in the same temporary room see each other from anywhere. Send files or a text message; the recipient accepts or declines.

```
https://yourfile.here/k9x4#m3Le6eUlBMX1l1a5ZLznQg
                      └┬─┘ └──────────┬─────────┘
                 share code      encryption key (never sent to the server)
```

## How it works

The server is a single Go binary. It serves the web app (Vite + React + TypeScript, embedded at build time) and two WebSocket endpoints that only introduce browsers to each other and relay WebRTC signaling. It never sees file contents, file names, messages or link keys.

### Link mode

```
 sender tab                     server                      recipient tab
 ──────────                     ──────                      ─────────────
 open /ws?role=sender  ───────▶  room "k9x4"
                                    ◀──────────  open /ws?role=receiver&code=k9x4
 offer / ICE  ◀──── relayed signaling (SDP + ICE only) ────▶  answer / ICE

 ════════════════ WebRTC data channel, browser to browser ════════════════
 Hello(salt) ─▶ Offer ─▶           (sealed with AES-GCM)
                        ◀─ Accept  (proves the recipient holds the key)
 Chunk ─▶ Chunk ─▶ … ─▶ End        ◀─ Ack … ◀─ Done
```

When the sender's socket closes, the room is deleted and its code is tombstoned for 24 hours, so an old link keeps saying "gone" instead of pointing at someone else's files.

- The sender's browser generates a random 128-bit key and puts it in the URL fragment. Browsers never send the fragment to servers.
- Each recipient connection derives its own AES-GCM key from the link key with HKDF and a fresh random salt, so nonces are never reused across recipients.
- Every frame is sealed with a nonce made of a direction tag and a counter, so a dropped, replayed, or reordered frame fails to decrypt.
- The sender streams nothing until the recipient sends a sealed `Accept` frame, which proves it holds the key. Someone who guesses a share code gets encrypted file names and nothing else.

### Nearby mode

Every open home page connects to `/ws/nearby` with a display name (random, like "Quiet Otter", and editable). The server groups devices and shows each one the others it shares a group with:

- **Same network**: the same public IPv4 address, the same IPv6 /64, or any private address (when self-hosted on a LAN). At most 50 devices per network group.
- **Paired**: one device shows a six-digit code (valid five minutes, single use), the other types it in. Both get a random pair key, kept only in their browsers; reconnecting with it puts them back together on any network. Unpairing on either side ends it.
- **Temporary room**: a five-letter code. Everyone who enters it sees each other until they leave or close the tab.

Signaling is relayed only between devices that can see each other. Wrong pairing and room codes are rate-limited per IP.

There is no key in a link here, so nearby transfers rely on WebRTC's DTLS encryption, and both screens show a six-digit code to compare. The code is computed from both DTLS certificate fingerprints and a random nonce from each side, so a signaling server that swapped connection details would make the codes differ. Each side commits to its nonce (sends its SHA-256) before seeing the other's, so a man in the middle can't grind certificates or nonces until the codes collide: it gets one one-in-a-million guess per connection. Comparing is optional; it is there for when it matters.

One caveat: on mobile networks, many unrelated people can share one public IPv4 address (carrier-grade NAT), so strangers may see each other's device names. Nothing is sent without the recipient accepting, and pairing or rooms avoid the problem.

### Both modes

- Several files can go at once. Chrome and Edge write them into a folder the recipient picks; other browsers download them as one ZIP (stored, no compression; past 4 GB each file downloads on its own).
- The WebRTC channel is DTLS-encrypted, so a TURN relay only ever sees ciphertext.
- As with any web app, you trust the server to deliver honest JavaScript. Self-host if that matters to you.

### Flow control

The sender reads files in 64 KB slices (smaller if the peer's SCTP limit requires it), respects the data channel's buffered amount, and keeps at most 256 chunks (about 16 MB) unacknowledged. The recipient acknowledges every 16 chunks after writing them, so a slow disk slows the sender instead of filling memory.

### Saving on the recipient's side

Chrome and Edge stream straight to disk (File System Access API), so size is limited only by disk space. Other browsers collect files in memory and download them at the end. The page warns before more than 2 GB.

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

The end-to-end tests drive real browser tabs. Link mode: a 24 MB random file arrives with a matching SHA-256, a wrong key is refused, a missing key is explained, the link is gone once the sender's tab closes, and three files (one empty) arrive as a valid ZIP. Nearby mode, with two separate browser profiles: they find each other, both screens show the same code, files and a message arrive intact, declining reaches the sender, and pairing, rooms and renaming work. Set `FILE_BYTES` to try other sizes and `E2E_DEBUG=1` to see browser console output.

## Configuration

Flags or environment variables:

| Variable | Flag | Default | Purpose |
| --- | --- | --- | --- |
| `ADDR` | `-addr` | `:8080` | Listen address |
| `CODE_LENGTH` | `-code-length` | `4` | Characters in a share code (31-character alphabet, no 0/o/1/l/i) |
| `ICE_SERVERS` | `-ice-servers` | Cloudflare and Google STUN | JSON array of static `RTCIceServer` objects sent to browsers |
| `TURN_URLS` | `-turn-urls` | none | Comma-separated TURN URLs; each browser gets fresh credentials for them |
| `TURN_SECRET` | `-turn-secret` | none | Secret shared with coturn (`static-auth-secret`) |
| `TURN_TTL` | `-turn-ttl` | `12h` | How long an issued TURN credential stays valid |
| `CLIENT_IP_HEADER` | `-ip-header` | none | Trusted header with the client IP, e.g. `CF-Connecting-IP` |
| `ALLOWED_ORIGINS` | `-origins` | same host only | Extra WebSocket origin patterns, comma-separated |
| `DEBUG` | `-debug` | off | Verbose logging |

Built-in limits: 10,000 open links per server, 20 per IP address, 16 recipients per link, 64 KB per signaling message.

## Deploy on a VPS (Docker, nginx, Cloudflare)

On a server that already runs other apps, follow [AGENTS.md](AGENTS.md): it is a step-by-step, non-disruptive install (look first, add only this project's pieces, verify the other sites still answer), written so a coding agent on the server can follow it too.

The stack is two containers: the app, published only on `127.0.0.1:8080` so the host's nginx is the single way in, and coturn for recipients whose networks block direct connections. Each container runs read-only, without Linux capabilities, with memory and process limits, on its own network.

```
visitor ──HTTPS──▶ Cloudflare ──HTTP:80──▶ nginx (host) ──▶ 127.0.0.1:8080  app container
visitor ──UDP/TCP 3478 + relay ports──────────────────────▶ coturn container  (turn.yourfile.here)
```

**1. Cloudflare**

- `yourfile.here`: A record to the VPS, Proxied. SSL/TLS mode Flexible. WebSockets on (the default).
- `turn.yourfile.here`: A record to the VPS, DNS only. Cloudflare can't proxy TURN.

**2. Containers**

```sh
git clone https://github.com/iprodev/yourfile.here && cd yourfile.here
cp .env.example .env        # set PUBLIC_IP and TURN_SECRET (openssl rand -hex 32)
docker compose up -d --build
docker compose ps           # app should turn "healthy"
```

**3. nginx**

```sh
sudo cp deploy/nginx/yourfile.here.conf /etc/nginx/sites-available/yourfile.here
sudo ln -s /etc/nginx/sites-available/yourfile.here /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

The site config restores visitors' real IPs from `CF-Connecting-IP`, trusting it only from Cloudflare's address ranges, and passes them to the app as `X-Real-IP`. It proxies the WebSockets under `/ws` (links and nearby mode) and must not redirect to HTTPS: with Flexible, Cloudflare already does that and a redirect would loop.

**4. Firewall**

Open `80/tcp` (ideally only to Cloudflare's ranges), `3478/tcp`, `3478/udp` and the relay range (`49160-49200/udp` by default). Keep `8080` closed; it is bound to localhost anyway.

**5. Check it**

```sh
curl -s http://127.0.0.1:8080/healthz
FORCE_RELAY=1 BASE_URL=https://yourfile.here npm --prefix web run e2e   # from any machine with Chrome
```

The second command sends a file with both browsers forced through TURN, which proves coturn and the issued credentials work.

**Updating:** `git pull && docker compose up -d --build`

### TURN credentials

The app signs a credential for each visitor with the TURN REST API scheme coturn checks with `use-auth-secret`: the username carries an expiry time, the password is an HMAC of it. Credentials can't be reused after they expire, and the TURN server is useless to anyone who doesn't ask the app first. Senders fetch fresh credentials for each new recipient, so a tab left open for days keeps working. coturn refuses to relay to loopback, private and Docker ranges, so it can't be used to reach the host.

### About Flexible mode

With Flexible, the hop from Cloudflare to the VPS is plain HTTP. Files and keys never cross it, but the app's JavaScript does, and the encryption is only as trustworthy as that JavaScript. For production, switch to Full (strict): create a free Origin Certificate in Cloudflare, add the `listen 443 ssl` lines at the bottom of the nginx config, and change the mode in Cloudflare.

### TURN over TLS

Some networks only let HTTPS-looking traffic out. To add `turns:` on 5349, get a certificate for `turn.yourfile.here` (it is DNS only, so Let's Encrypt works), mount it into the coturn container, replace `no-tls` with `cert=` and `pkey=` lines in `deploy/turnserver.conf`, publish `5349`, and add `turns:turn.yourfile.here:5349?transport=tcp` to `TURN_URLS`.

## Project layout

```
server/          Go server: signaling, static file serving, security headers
  hub.go         link mode: rooms, codes, tombstones, relay
  lobby.go       nearby mode: network groups, pairing, rooms, relay
  ice.go         ICE config and short-lived TURN credentials
  public/        build output of web/ (embedded, not committed)
web/
  src/lib/transfer/  protocol, flow control, save targets, ZIP writer
  src/lib/link/      link mode sender and receiver
  src/lib/nearby/    lobby client, sessions with verification codes, names
  src/pages/         home (link + nearby) and receive screens
  e2e/           headless Chrome transfer test
deploy/          coturn config and the nginx site for Cloudflare
docker-compose.yml   app + coturn, hardened and isolated
```

## Roadmap

- QR codes for share links, pairing codes and rooms
- Install as an app with a share target on Android and iOS
- Streaming downloads in Firefox and Safari through a service worker
- Localization, including right-to-left languages

---

© 2026 Hemin Chawroka Yekshava. All rights reserved.
