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
| `ICE_SERVERS` | `-ice-servers` | Cloudflare and Google STUN | JSON array of static `RTCIceServer` objects sent to browsers |
| `TURN_URLS` | `-turn-urls` | none | Comma-separated TURN URLs; each browser gets fresh credentials for them |
| `TURN_SECRET` | `-turn-secret` | none | Secret shared with coturn (`static-auth-secret`) |
| `TURN_TTL` | `-turn-ttl` | `12h` | How long an issued TURN credential stays valid |
| `CLIENT_IP_HEADER` | `-ip-header` | none | Trusted header with the client IP, e.g. `CF-Connecting-IP` |
| `ALLOWED_ORIGINS` | `-origins` | same host only | Extra WebSocket origin patterns, comma-separated |
| `DEBUG` | `-debug` | off | Verbose logging |

Built-in limits: 10,000 open links per server, 20 per IP address, 16 recipients per link, 64 KB per signaling message.

## Deploy on a VPS (Docker, nginx, Cloudflare)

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

The site config restores visitors' real IPs from `CF-Connecting-IP`, trusting it only from Cloudflare's address ranges, and passes them to the app as `X-Real-IP`. It proxies the `/ws` WebSocket and must not redirect to HTTPS: with Flexible, Cloudflare already does that and a redirect would loop.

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
server/          Go server: signaling hub, static file serving, security headers
  hub.go         rooms, codes, tombstones, relay
  ice.go         ICE config and short-lived TURN credentials
  public/        build output of web/ (embedded, not committed)
web/
  src/lib/       crypto, framing, signaling, sender and receiver logic
  src/pages/     home (send) and receive screens
  e2e/           headless Chrome transfer test
deploy/          coturn config and the nginx site for Cloudflare
docker-compose.yml   app + coturn, hardened and isolated
```

## Roadmap

- Several files in one link (streamed as a zip)
- Streaming downloads in Firefox and Safari through a service worker
- QR code for the link
- Localization, including right-to-left languages

---

© 2026 Hemin Chawroka Yekshava. All rights reserved.
