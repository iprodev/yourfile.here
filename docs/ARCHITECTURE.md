# How yourfile.here works

This page is for people who want to know what happens under the hood, change the code, or install without the installer. To install, the [README](../README.md) is all you need.

## The pieces

```
 browser ──HTTPS──▶ Cloudflare ──HTTP:80──▶ nginx (on your server) ──▶ 127.0.0.1:8080  app container
 browser ──UDP/TCP 3478 + relay ports──────────────────────────────▶ coturn container (turn.<domain>)
 browser ◀═══════════════ WebRTC data channel (files) ═══════════════▶ browser
```

- **The app** is a single Go binary. It serves the web app (Vite + React + TypeScript, embedded at build time) and two WebSocket endpoints that only introduce browsers to each other and relay WebRTC signaling. It never sees file contents, file names, messages or link keys.
- **coturn** relays encrypted traffic for the minority of people whose networks block direct connections.
- **nginx** on the host is the only way in to the app, which listens on localhost.
- **The relay for apps** (optional, off until `sudo ./yourfile p2p` turns it on) is an [iroh](https://iroh.computer) relay, on `turn.<domain>` too: two of the native apps on different networks meet through it, connect directly over QUIC where their networks allow it, and stay on it where they don't (docs/PROTOCOL.md, "Between two apps"). It asks the app which apps may use it.

## Link mode

```
 sender tab                     server                      recipient tab
 ──────────                     ──────                      ─────────────
 open /ws?role=sender  ───────▶  room "k9x4m"
                                    ◀──────────  open /ws?role=receiver&code=k9x4m
 offer / ICE  ◀──── relayed signaling (SDP + ICE only) ────▶  answer / ICE

 ════════════════ WebRTC data channel, browser to browser ════════════════
 Hello(salt) ─▶ Offer ─▶           (sealed with AES-GCM)
                        ◀─ Accept  (proves the recipient holds the key)
 Chunk ─▶ Chunk ─▶ … ─▶ End        ◀─ Ack … ◀─ Done
```

```
https://yourfile.here/k9x4m#m3Le6eUlBMX1l1a5ZLznQg
                      └─┬─┘ └──────────┬─────────┘
                   share code     encryption key (never sent to the server)
```

A share code has 5 characters from a 31-character alphabet (about 29 million codes). A network (an IPv4 address or IPv6 /64) that tries 30 codes that don't exist within 10 minutes is refused until the window passes, before its code is even looked up.

When the sender stops sharing or closes the tab, the room is deleted and its code is tombstoned for 24 hours, so an old link keeps saying "gone" instead of pointing at someone else's files. When the sender's connection only drops (a phone changing networks, the server restarting for an update), the link waits for it:

- The server can tell the two apart. Stop sharing sends `stop`. A page that's going away (closed, reloaded or left: `pagehide`) sends `stop` on its socket too, and posts the code and token to `POST /api/link/end` with `navigator.sendBeacon`, which still goes once the page is gone: the files and the token are only in the page, so after a reload there's nothing to take the link back with. A page kept for going back to (`pagehide` with `persisted`) keeps its link, and so does one that's only in the background (a phone switching apps), which fires `visibilitychange` instead. `/api/link/end` needs the link's token; a wrong one counts as a wrong code, and a network with too many gets 429. A closing tab's WebSocket close frame also ends the link, but it isn't enough on its own: behind Cloudflare it didn't reach the app, and the link waited out `LINK_GRACE`. A connection that ends without any of these keeps the room for `LINK_GRACE` (2 minutes), and recipients are told `sender-away`, then `sender-back`.
- Recipients and nearby devices leave as soon as their socket ends, with a close frame or without. `web/e2e/goodbye.mjs` runs through a front door that drops close frames (`web/e2e/front-door.mjs`): a closed or reloaded sender's link is gone at once, by the beacon alone when nothing more gets through on the socket; a page kept for going back keeps it; a cut connection leaves it waiting, and the sender takes it back; a closed nearby app leaves the other's list at once.
- With its code, the sender gets a token: a random nonce and an HMAC of the code with it, keyed with a secret derived from `TURN_SECRET`. The sender's app reconnects with both, backing off from 1 to 10 seconds (at once when the device comes back online), and gets the same link back.
- The token can be checked without remembering anything, so a server that restarted takes the link back too. (Such a server may meanwhile give the code to a new link; the nonce tells the two apart, and the new one keeps it.) For `LINK_GRACE` after it starts, a recipient who opens a link it doesn't know yet is told `wait` and held until the sender is back. Leaving before then counts as a wrong code, so holding can't be used to guess codes.
- A transfer that's already running carries on: files don't pass through the server.

The sender can also show the link as a QR code. **Scan QR** on the Home tab reads one, with the camera or from a photo (the same scanner as Connect offline, below), and opens it in the app if it's a download link on the same site; anything else it says isn't one.

- The sender's browser generates a random 128-bit key and puts it in the URL fragment. Browsers never send the fragment to servers.
- Each recipient connection derives its own AES-GCM key from the link key with HKDF and a fresh random salt, so nonces are never reused across recipients.
- Every frame is sealed with a nonce made of a direction tag and a counter, so a dropped, replayed, or reordered frame fails to decrypt.
- The sender streams nothing until the recipient sends a sealed `Accept` frame, which proves it holds the key. Someone who guesses a share code gets encrypted file names and nothing else.

## Nearby mode

Every open app connects to `/ws/nearby` with a display name (random, one of 4,096 like "Quiet Otter", and editable), a random tag that's new each time the page loads (so two devices that happen to have the same name stay apart, and one that reconnects replaces its old entry), whether it's a phone, tablet or computer, and its platform (`iphone`, `ipad`, `android`, `mac`, `windows`, `linux` or `chromeos`, from the browser's user agent), which others see as its type ("iPhone", "Android phone"). The server passes on only those values; an older app that sends none is shown by kind ("Phone"). The server groups devices and shows each one the others it shares a group with:

- **Same network**: the same public IPv4 address, the same IPv6 /64, or any private address (when self-hosted on a LAN). At most 50 devices per network group.
- **Paired**: one device shows a six-digit code (valid five minutes, single use), the other types it in. Both get a random pair key, kept only in their browsers; reconnecting with it puts them back together on any network. Unpairing on either side ends it.
- **Temporary room**: a five-letter code. Everyone who enters it sees each other until they leave or close the app. At most 20 devices in a room, and 8 on one pair key.

Signaling is relayed only between devices that can see each other. Pairing codes may be typed with Persian or Arabic digits. A network (an IPv4 address or IPv6 /64) that tries 20 wrong pairing or room codes within 10 minutes is refused until the window passes.

The app pings its socket every 20 seconds and counts it as dead after 45 seconds without hearing anything, or 8 seconds after the network changes or the page comes back into view without an answer. A phone that changed networks can otherwise keep a dead socket "open" for minutes, and look online to everyone else. The link socket is watched the same way.

There is no key in a link here, so nearby transfers rely on WebRTC's DTLS encryption, and both screens show a six-digit code to compare. The code is computed from both DTLS certificate fingerprints and a random nonce from each side, so a signaling server that swapped connection details would make the codes differ. Each side commits to its nonce (sends its SHA-256) before seeing the other's, so a man in the middle can't grind certificates or nonces until the codes collide: it gets one one-in-a-million guess per connection.

### Connect offline

Without the server, two devices can't find each other or swap connection details, so the people do it with their cameras (`web/src/lib/nearby/offline.ts`):

1. The first device makes a WebRTC offer, waits for gathering to finish (at most 3 s) and shows it as a QR code.
2. The second device scans it, answers, and shows its answer as a QR code. The first scans that. The data channel opens directly over the local network.

Addresses. Without camera or microphone access, browsers hide local addresses behind mDNS `.local` names, which some Wi-Fi networks don't pass between devices; two devices offering only such names can't connect there. So the first device opens the camera for a moment while it makes its code (it needs the camera to scan the reply anyway), and the second makes its answer while its scanner is running: both codes then carry real local addresses. When the device thinks it's online it also asks Cloudflare's STUN server for its public address, which helps on networks that keep devices apart. A code lists up to 5 addresses, best first: by the browser's `network-cost` (Wi-Fi before mobile data), local before public, IPv4 before IPv6.

Hotspots. A phone that shares its mobile data is a router for the devices on its hotspot. Safari, and so every browser on iOS, offers WebRTC only the address the default route uses and, once the camera or microphone is allowed, the addresses of the interface that reaches the site (WebKit's `LibWebRTCNetworkManager`). On an iPhone sharing its hotspot both are mobile data, so it never advertises the hotspot's own address. A local path can still form: on mobile networks that reach IPv4 through NAT64, WebKit opens its IPv4 socket on every interface (`NetworkRTCUDPSocketCocoa`), so the iPhone's checks can reach a device on its hotspot, which answers to where they came from. Whether a connection ends up local is therefore something to observe, not assume. Between two iPhones on one's hotspot it usually isn't: each offers only a `.local` name for its own address and the carrier's public address, the hotspot iPhone can't look up the other iPhone's name (an Android phone's it can), and the only way left goes out to the carrier and back through its NAT, which in one test ran at 20 KB/s. The notice on such a transfer then offers **Try a direct connection** on a device whose browser hid its addresses, where that helps (WebKit: Safari, and every browser on iPhone and iPad): the camera turns on while ICE restarts from that side, and WebKit stops hiding addresses on the page's existing connections once it may use the camera, so the other device gets the real local address. The transfer carries on through the restart. Between two browsers the connection keeps its path until the new one is ready. The app's end keeps its addresses across a restart, and a browser that is given the addresses it was already using drops those pairs before it makes them again: for a moment it has nothing to try, and says the connection failed. `PeerLink` therefore counts "failed" only once it has lasted a second, and the same goes for a restart the app starts to bring in the relay, which before 0.11.0 ended a transfer from the app to a browser that needed the relay before it began. The device that tries isn't always the one that made the first offer (the receiver's notice offers it too). Its offer is then answered by the device that offered first, which must answer as the side of DTLS it already is; the app before 0.11.0 didn't, the browser refused the answer, and the connection was lost, so a browser offers it to the receiver only when the sender says it answers that (`retry` in `caps`, docs/PROTOCOL.md). `web/e2e/isolated.mjs` checks all of this on a network built from Linux namespaces: a router whose two devices can't reach each other (as a Wi-Fi that keeps its clients apart), a browser that hides its addresses on one and the app on the other, and the relay on an address of its own, unlike the suites that run everything on one machine, where a relay's address is the devices' own and a connection finds ways around what's being checked. The transfer has to arrive through the relay whichever of the two sends, and through Try a direct connection tapped in the middle of it, whether the router lets them through to each other at that moment (the notice then goes away) or not.

Chrome, and the browsers built on it, decide when a connection is made: a page that may use the camera or microphone gets real local addresses on its new connections, and an existing one keeps its `.local` names even through an ICE restart. Chrome remembers the permission. So there the notice offers **Allow the camera** instead (`allowWouldHelp` in `web/src/lib/rtc.ts`: a Chromium browser, a camera, and camera access neither allowed nor refused yet): it asks for the camera, turns it off again at once, and says the next transfer can go straight across; the one under way finishes as it is. Both screens offer it, since what matters is usually the other side's address. The case it's for is a second router: a device behind a router that's plugged into the main one (its own subnet, behind its NAT) can't look up a `.local` name on the main network, nor the other way round, since multicast doesn't cross a router, and most home routers don't loop a connection to their own public address back inside (hairpin), so the only way left is the relay. Once the device on the main network shows its real address, the one behind the second router reaches it (its router routes to the main network), the first sees where the checks come from (a peer-reflexive candidate) and answers there, and they connect directly. `web/e2e/subnets.mjs` builds that network from Linux namespaces (two subnets, the second router's NAT, the main router's NAT without hairpin, no STUN or relay) with a Chrome on each side hiding its addresses: they can't connect until the device on the main network may use the camera, and then do, both ways. The suite needs root, or sudo without a password, and runs itself under sudo.

A device's real local addresses go only to devices on the same network: for any other (a room or a pairing elsewhere), the session strips host candidates that show an address, and blanks the local address a server-reflexive candidate names (`withoutOwnAddresses`). `.local` names, public addresses and relay candidates still go, so such a device loses nothing it could use. An offline link and every transfer look at the address pair in use every few seconds (`pairLines` and `routeOfPair` in `web/src/lib/rtc.ts`). Between devices on one network, a pair of their own addresses is local whatever the addresses look like: no relay, no address from STUN, and no public address the checks came from (that is a router's, on the way out and back in). On a phone's hotspot the phone's end is often its mobile address (from the carriers' shared range 100.64.0.0/10, or a mobile IPv6 address), which Chrome shows once the camera is allowed, and what a device on the hotspot sends there never leaves the phone; before 0.6.5 that pair counted as over the internet, so the transfer said it wasn't going directly and opened lanes. `web/e2e/hotspot.mjs` builds that network from Linux namespaces (the carrier's NAT, the phone's mobile address and its hotspot behind its own NAT, no STUN or relay), with the phone's Chrome using only its mobile connection, as on Android, and the camera allowed on both: a transfer goes straight across each way, and neither screen says otherwise. Like the subnets suite, it needs root or sudo without a password. The dialog and the device's row say when an offline link isn't local, and a transfer between two devices on one network that goes over the internet or the relay says so on both screens.

A code carries only what a connection needs: `YF1|o or a|ice-ufrag|ice-pwd|DTLS fingerprint (base64url)|setup|mid|up to 5 address port pairs`, about 100 to 200 characters, so the QR code stays small enough to read from a phone screen. The other side rebuilds a full session description from a fixed data-channel template. Every field is validated, since anyone can show a code.

The connection is then a small control channel that does the server's job for this pair: the two devices swap names (`hello`) and relay the setup messages of each transfer (`signal`), and `bye` ends it. A message sent the moment a channel opens can be lost, and a channel the other side opened can arrive already open without an open event, so each side repeats its hello, asking for one back, until the other side's arrives. When it fails and the two codes' local addresses are on different networks (a second router, a mesh point, a guest network), the dialog says so.

Transfers run on the same peer connection, each on a data channel of its own: the sender picks a channel number (even on the inviting device, odd on the other, from 64), sends it as `{open: n}` through the control channel, and both create the channel with `negotiated: true, id: n`. The receiver says `ready` once its end is open, and the sender begins when both ends are. Inside the channel it's an ordinary nearby session with the same verification code (from both connection fingerprints and fresh nonces per transfer). Reusing the connection matters: it's the one the scanned codes set up, with real local addresses, while a new connection made without the camera offers only `.local` names and often ends up going through the carrier (on a phone's hotspot, at mobile-data speed). A device on an older version doesn't say `channels` in its hello and gets a new peer connection per transfer, as before. Scanning is the trust step here: the scanned codes pin both DTLS certificates of the control channel, and everything after it travels inside that channel.

QR codes are drawn as SVG (`uqr`). Scanning uses the browser's `BarcodeDetector` where it supports QR codes, otherwise `jsQR`, loaded only when needed. The camera runs only while the scanner is open, frames are read in memory and dropped, and the server's `Permissions-Policy` allows the camera for the site itself and nothing else. **Choose a photo** reads the code from a picture instead (on phones: the system camera or the photo library, which works even where the site isn't allowed the camera), trying a few sizes since camera photos are large.

A device connected offline that's also listed by the server is shown once, as the direct connection. If the connection to the server drops, a device that a transfer is still going to stays in the list until that transfer ends, and the lobby socket gives up connecting after 8 seconds (Wi-Fi without internet can leave it hanging) and retries as soon as the browser reports it's online again.

On mobile networks, many unrelated people can share one public IPv4 address (carrier-grade NAT), so strangers may see each other's device names. Nothing is sent without the recipient accepting, and pairing or rooms avoid the problem. A device on IPv4 and one on IPv6 don't group automatically even on the same Wi-Fi.

## Both modes

- Several files can go at once. Chrome and Edge write them into a folder the recipient picks; other browsers keep them in memory (below).
- A folder keeps its shape: each file's name in the offer is its path in the folder ("Trip/Day 1/beach.jpg"), from the folder picker (`webkitRelativePath`) or from walking a dropped folder. The receiver cleans every part of a path (no `.` or `..`, no empty parts, at most 16 deep), Chrome and Edge make the subfolders, and a ZIP keeps the paths.
- **Choosing files on Android** (`web/src/lib/transfer/pick.ts`). A file input there opens a chooser of the camera, the sound recorder and the apps that take any file, and on some phones (Xiaomi's, for one) that's only **Photos & videos**, the system's photo picker, with no way to the phone's other files. Where Chrome has the File System Access picker (Chrome 132 and later), **Choose files** and a device's tile open it instead: it's the system's document picker, with every file on the phone and in its cloud apps, and photos and videos under Recent, Images and Videos. Cancelling it does nothing; if it fails, the page goes back to the input's own chooser.
- A link can carry a message instead of files: an offer with text and no files, which arrives with the offer.
- Progress shows the speed (over the last three seconds) and, from it, the time left. Both count the bytes that have reached the recipient, parts that came in early and wait for an earlier one included (with lanes, the recipient reports them: see **Lanes**), so they don't stop and then jump while one connection catches up. The progress bar and **Delivered** still count only what has been written, in order, and confirmed. Both sides repeat their progress every second, so when nothing arrives the speed falls to zero within three seconds.
- The sender reads files in 64 KB slices (smaller if the peer's SCTP limit requires it), respects the data channel's buffered amount, and keeps at most 256 chunks (about 16 MB) unacknowledged. The recipient acknowledges every 16 chunks after writing them (with lanes, every 4 parts that arrive), so a slow disk slows the sender instead of filling memory.
- On a slow path a transfer opens extra connections, lanes, and sends on all of them at once (see **Lanes** below).
- Chrome and Edge stream straight to disk (File System Access API), so size is limited only by disk space. Chrome refuses some names there (`" * / : < > ? \ |`, control and format characters such as the zero-width non-joiner in Persian names, a trailing dot or space, names Windows reserves), so a refused name is saved as the nearest one it takes: the zero-width non-joiner becomes a space, other refused characters `_`.
- Other browsers, which includes every phone, collect each file in memory as a `File`; the app warns before more than 2 GB. Pieces arrive in 64 KB chunks and are joined into 16 MB blobs as they come, and the file is made from those, so finishing a file never needs room for a second copy of it.
- While a link is live or a transfer runs, the app keeps the screen on (Screen Wake Lock, where the browser has it): a phone that locks its screen suspends the page, and the transfer with it.
- When a transfer is done, the recipient gets a sheet with what arrived (`web/src/components/Received.tsx`): a preview of each file (images, video and sound from `blob:` URLs, which the content security policy allows for media; text as text; anything else as its type), and **Share** (the Web Share API, where the browser can share those files) and **Download**. Several files download as one ZIP (stored, no compression), put together from the files themselves: their CRCs are worked out as they arrive, so nothing is copied; past 4 GB each downloads on its own. Files in memory are gone when the sheet closes, so until one is downloaded or shared, closing it asks twice. Files saved to disk are read back for the preview.
- The WebRTC channel is DTLS-encrypted, so a TURN relay only ever sees ciphertext.
- As with any web app, you trust the server to deliver honest JavaScript. Self-host if that matters to you.

## The installable app

The web app is a Progressive Web App: a manifest, icons, and a service worker (built from `web/sw.js`).

- The service worker keeps one complete copy of the app per build, so the installed app opens without a network. Page loads go to the network first, so an online visit always gets the newest build, but after 3.5 seconds without an answer, or when the answer is a server error (nginx's 502 while the app restarts for an update, or Cloudflare's 52x pages), the saved copy opens instead; built assets have content hashes and are served from the saved copy. It never touches `/ws`, `/api/`, `/healthz` or `/version.json`.
- **Versions and updates.** Every build has an id: a hash of everything that goes into it (sources, `VERSION`, lockfile). The build writes it into the app, into `/sw.js` (with the list of files to keep) and into `/version.json`, which the server sends with `Cache-Control: no-cache`, like `/sw.js` and `index.html`. The app (`web/src/lib/update.ts`) fetches `/version.json` two seconds after it starts, every 30 minutes, when it comes back on screen (at most every 5 minutes) and when the device comes online. When the id differs, it has the browser install the new service worker, which downloads the whole new build but doesn't take over by itself. The app then tells it to take over and reloads, but only when that interrupts nothing: not while a link is live, a transfer is running, a dialog is open or a text field has focus. Otherwise it shows a banner with **Restart now** and reloads once it is idle and hidden. It reloads at most once per build, so a stale cache somewhere can't cause a loop. Rebuilding unchanged sources gives the same id, so `./yourfile update` without changes never reloads anyone.
- **Share target**: on Android and in desktop Chrome and Edge, the installed app appears in the system share menu. The service worker receives the shared files at `POST /share-target`, parks them in Cache Storage and opens `/?shared=1`, where the app picks them up and makes a link. Shared text opens the Nearby tab ready to send as a message. If the service worker isn't running, the server answers `POST /share-target` with a redirect to the app.
- iOS can add the app to the home screen but doesn't support share targets for web apps.
- **No zooming**, as in an installed app: the viewport (`maximum-scale=1, user-scalable=no`) stops it in Chrome on Android and the zoom into a text field on iPhones, `touch-action: pan-x pan-y` on the page stops pinch and double-tap zoom where browsers honour it, and `web/src/lib/zoom.ts` cancels Safari's pinch (gesture events) and a touchpad pinch (a wheel event with Ctrl). Ctrl and + still zoom in desktop browsers, for whoever needs larger text; a phone's accessibility setting that forces zoom also still works.

## Link previews

What WhatsApp, Telegram, Facebook, X, Slack, LinkedIn and others show for a link to the app comes from Open Graph tags in the page, which their crawlers read without running scripts. So the server writes them into `index.html` as it serves it (`server/preview.go`), in place of what's between `<!-- preview -->` and `<!-- /preview -->`:

- **Which page.** A shared link (`/<code>`, as the app reads it) says **Your file. Here.** and that someone is sharing something, with `robots: noindex`: the server doesn't know what's in it, and the preview never says. Any other page is the home page's, with a canonical link and an `hreflang` link per language (`/?lang=fa`).
- **The tags.** `og:type`, `og:site_name`, `og:url`, `og:title`, `og:description`, `og:locale` with `og:locale:alternate` for the other languages (Facebook's codes: `cb_IQ` is Sorani, `ku_TR` Kurmanji), `og:image` with `secure_url`, `type`, `width`, `height` and `alt`, the matching `twitter:` tags with `summary_large_image`, and the page's `description` and `<html lang dir>`.
- **Which language.** `?lang=` in the address (one of the app's codes), then Facebook's `fb_locale` and `X-Facebook-Locale`, then `Accept-Language` (WhatsApp and iMessage make the preview on the sender's phone, in its language), else English. Telegram's and X's crawlers send no language, so a link meant for, say, Persian speakers can carry `?lang=fa`; the app then opens in Persian too, unless the person picked a language in **This device**. Pages are sent with `Vary: Accept-Language`.
- **The texts** are in `web/src/lib/preview.ts`, translated in the catalogs like everything else (`npm run i18n` checks them). The build writes `og.json` from them and the catalogs, with the picture's size and an address that changes with its contents (`/og.jpg?v=<hash>`, cached for a week).
- **The picture** (`web/public/og.jpg`, 1200 × 630, about 40 KB) is Pip on the way across the app's gradient, with the name and no other words, so it serves every language; what matters stays in the middle 630 pixels, which is what platforms that show a square keep. `node web/scripts/og-image.mjs` draws it again with Chrome.
- **Addresses** in the tags must be complete: `PUBLIC_URL` (the containers get `https://<DOMAIN>`), or else the address the request came to. Without `og.json` (a build from before it), pages are served as built.

## Languages

Every text on screen is written in English in the code and passes through `t()` (`web/src/lib/i18n.ts`): `t('Save {n} files', { n })`. `tx()` does the same for a sentence with an element in it (a link, a button), and `msg()` marks a text kept in a list, to be passed through `t()` where it's shown. The other languages are catalogs in `web/src/i18n/<code>.json`: en, fa, ckb (Kurdish Sorani), kmr (Kurdish Kurmanji), ar, tr, fr, es, pt, de, sv. A catalog maps a text's id, a hash of the English text (FNV-1a in base 36), to its translation. A text with a count can have one translation per plural form instead (`{"one": …, "few": …, "other": …}`, as `Intl.PluralRules` names them), which Arabic uses; `n` picks the form. Numbers in a text, sizes, speeds and times are written the language's way (Persian digits in Persian, `Mo` in French), but codes, links and versions stay as they are. A changed English text gets a new id, so its old translations stop applying until they're redone, and the text shows in English meanwhile.

The language is the one the person picked in **This device** (kept in `localStorage` as `yourfile.lang`), or else the one the address asks for (`?lang=fa`, from the link previews' language links), or else the first of the browser's languages the app has: `ku` with `-IQ`, `-IR` or `-Arab` is Sorani, any other `ku` Kurmanji. Its catalog is loaded before the first render (each is a chunk of its own, kept by the service worker like the rest of the build), and `<html lang dir>` follows it. The stylesheet uses logical properties where left and right matter, keeps codes, links and digit groups left to right in every language, turns off letter spacing for Arabic script (it breaks the joined letters), and draws Arabic script with Vazirmatn (only its Arabic subset, loaded when such text is on screen). Picking a language re-renders the app without reloading it, so nothing in progress is interrupted. The Privacy and Terms of use pages stay in English, the version that applies, with a line saying so in the page's language.

`npm run i18n` (part of `make test`) finds every `t('…')`, `tx('…')` and `msg('…')` in the code and checks each catalog: a missing or unused translation, or one whose `{placeholders}` don't match the English, fails it. `node scripts/i18n.mjs missing fa` lists what Persian still needs, as JSON to fill in. To add a language, add it to `LANGUAGES` in `i18n.ts` and add its catalog.

## TURN credentials

The app signs a credential for each visitor with the TURN REST API scheme coturn checks with `use-auth-secret`: the username is an expiry time and a tag naming the visitor's network (an IPv4 address or IPv6 /64, as an HMAC with the secret, so the relay's log doesn't show it), and the password is an HMAC of the username. The expiry is rounded to the credential lifetime (an hour by default), so every credential one network gets within that hour has the same username, and lasts one to two hours. An expired credential can't start a relay session; a session already running keeps going, since coturn checks the credential when the session starts. A page reuses a credential for up to five minutes and then fetches a fresh one, so an app left open for days keeps working. coturn refuses to relay to loopback, private and Docker ranges, so it can't be used to reach the host.

**Relay only when needed** (`web/src/lib/rtc.ts`). Every connection starts with STUN only. If it hasn't connected within 4 seconds, or the direct attempt fails, the side that made the offer adds the TURN servers and restarts ICE. A direct path that is still forming gets more time first, up to 12 seconds in all: one that checks are getting through on, and, between devices known to share a network, any that is still being tried. The restart throws away the checks under way, and across a phone's hotspot those can take several seconds; restarted, the way over the internet can win instead. The other side adds them when that second offer arrives. A direct connection, which is most of them, never opens a relay session (browsers otherwise reserve one for every connection, used or not), and a connection that needs the relay starts 4 to 12 seconds later. At that point each side fetches fresh TURN credentials, so a page left open for days never offers expired ones. A transfer between devices on one network that doesn't go directly says so on both screens.

**Your own relay** (`web/src/lib/relay.ts`, This device → Advanced). A person can add a TURN server of their own: address, username and password, kept in `localStorage` (`yourfile.relay`) on that device only. It's used one of three ways. **Alongside ours**: it's offered from the start of every connection (it's their server, so holding a session on it is theirs to decide, and a connection through it needn't wait), and ours come in only if it doesn't work out: while a pair through it, or through the other device's own relay, is still being tried, the connection gives it the time any relay gets before bringing ours in (`keepWaiting` in `rtc.ts`; without that, ours came in after the few seconds a direct path gets, the restart threw away the checks under way, and ours won), and it's listed before ours, which a browser prefers when both work. **Instead of ours**: the same, and ours never do (`siteRelays` is empty). **Always**: connections use relay addresses only (`iceTransportPolicy: 'relay'`), through theirs alone, so everything goes through it even when a direct connection would work, and the other device only ever hears relay candidates. This covers link and nearby transfers, their lanes (the way the main connection goes: through their own relay when it does, at either end, which `isOwnRelayEnd` tells from the browser's statistics, and through ours only alongside, when the main connection goes through ours; before 0.7.5, alongside, lanes were given both and took ours) and offline links (where a relay on the local network works without the internet). Only one side needs one: the other device reaches the relay's address. **Test** asks it for a session as a connection would, with relay addresses only, and says whether it gave one, turned down the username or password (an `icecandidateerror` 401), or didn't answer. A setup link (below) or its QR code opens This device on another device, which says how it will be used, asks before it uses it, and then tests it from there, so a firewall in the way shows before a transfer needs it. The code can also be scanned inside the app (**Scan a setup code**, or **Scan QR** on Home, which takes download links and setup codes), and a whole link pasted into the address is offered the same way: an app on an iPhone's Home Screen keeps its storage apart from Safari, where links open, so scanning inside it is the only way in there. Elsewhere the installed app and the browser share `localStorage`, and every open window follows a change made in another (the `storage` event). Opened from its icon, the app drops `?source=app` from its address at once, so a setup link opened while it's open (a phone sends it to the open app) only changes the part after the `#`: no reload under a transfer. The manifest has no `launch_handler`: it's desktop-only, and `focus-existing` would leave every launch (a download link, the share target's POST) for the page to handle itself. Between devices on one network, a pair through this device's own relay at a private address counts as local (`routeOfPair`): the data stays on that network. With **Always**, a pair through the relay isn't called a detour. The relay suite runs a third coturn with a username and password: Test tells a working relay from a wrong password, one that can't be reached and an address that isn't one; set instead of ours on the sending device only, which can't go directly, a transfer goes through it and never through ours; its setup link adds it on another device after asking, and tests it there; its code is offered when scanned from a picture (in This device and in Scan QR) or pasted; opened in an app that's already open, it's offered without a reload; saved in one window, another shows it at once; set to always, a transfer that could go directly goes through it, and the other side hears only relay addresses; and alongside ours on both devices, a transfer through it big enough for lanes sends them through it too, never through ours.

**Setup links** are how other apps hand a relay to this one ([YourTURN](https://github.com/iprodev/YourTURN) makes them), so their format stays put (`web/test/relay.test.ts` pins it): the app's address, then `/#device/relay=`, then the UTF-8 JSON below in base64url (RFC 4648 §5; padding and plain base64 are accepted too). Everything is after the `#`, so the server never gets it, and it includes the password.

```json
{"u": ["turn:192.168.1.10:3478?transport=udp"], "n": "office", "p": "open-sesame", "m": "always"}
```

- `u`: the relay's addresses, 1 to 4, each `turn:` or `turns:` (one without either gets `turn:`).
- `n`, `p`: its username and password, 1 to 256 characters each. A relay's shared-secret passwords expire, so a link carries a fixed username and password.
- `m`: how it's used, `alongside`, `instead` or `always`. Missing or unknown means `alongside`.

That example is `https://yourfile.here/#device/relay=eyJ1IjpbInR1cm46MTkyLjE2OC4xLjEwOjM0Nzg_dHJhbnNwb3J0PXVkcCJdLCJuIjoib2ZmaWNlIiwicCI6Im9wZW4tc2VzYW1lIiwibSI6ImFsd2F5cyJ9`. Anything that doesn't fit is ignored, and the page opens as usual.

**Coming back after a drop** (`web/src/lib/rtc.ts`). Once a connection has connected, losing it (disconnected for 3 seconds, or failed) doesn't end the transfer. Both screens say **Reconnecting…**, and the side that made the offer restarts ICE every 5 seconds with the relay added, through whichever connection to the server it has then, until the connection is back or 2 minutes have passed. An ICE restart keeps the DTLS session and the data channel, so nothing starts over: the data channel waits with whatever was in flight, and the file carries on where it stopped. A phone moving from Wi-Fi to mobile data, or out of signal for a while, comes back this way. The restart needs both sides reachable through the server again, which may itself have restarted meanwhile. A link's sender takes its link back with its token, as it always has. A link's recipient takes its place back too: `joined` gives it a token (an HMAC of the code and its id, so it works after a restart), and the page rejoins with `peer` and `ptoken` whenever its connection to the server drops in the middle of a transfer. The server gives it the same id, closes any socket that still held it, and doesn't tell the sender, whose transfer goes on. A nearby device keeps its id the same way: `welcome` gives it a token, and its next `hello` carries both. An offline link has no server to restart through, so it can only come back by itself. `e2e/recover.mjs` cuts the network between two browsers in the middle of a transfer for 40 seconds, past the point where they count the connection as failed, restarts the server meanwhile, and checks the file arrives intact, by link and nearby.

A public relay is an attractive tool for attacks, and a hosting company sees attack traffic as coming from the server. So the relay is locked down:

- **No STUN.** coturn answers TURN requests only (`no-stun`). Unauthenticated STUN requests with a forged sender address are how a server gets used for reflection attacks. Browsers learn their public address from Cloudflare's STUN server and from the relay's own answers. (Chrome also sends STUN requests to TURN servers; coturn ignores them.)
- **UDP relays only** (`no-tcp-relay`): browsers never ask for anything else, and TCP relays would let a credential connect to any host.
- **Bandwidth.** Everything the relay sends leaves through the TURN container's own network interface, and a queue there (`tc`: HTB, shared between connections by `fq_codel`) holds it to `TURN_BANDWIDTH` (800 Mbit/s by default). So the relay can never flood anyone or take the server's whole connection from its other apps, and one fast connection still gets the full speed when the relay isn't busy. Packets wait in the queue rather than being dropped: coturn's own limits drop them, and a transfer then slows to well under the limit (in tests, 3.5 MB/s against a 5 MB/s limit, and 4.4 MB/s with the queue). `TURN_MAX_BPS` (25 MB/s, 200 Mbit/s) caps one session. The container's entrypoint (`deploy/turn-entrypoint.sh`) sets up the queue as root with `NET_ADMIN`, which only reaches the container's own network namespace, and then runs coturn as `nobody` with no capabilities. If the queue can't be set up, it falls back to coturn's own limits, where each session reserves `TURN_FALLBACK_MAX_BPS` (a 32nd of `TURN_BANDWIDTH` by default) when it starts and new sessions are refused once it's all reserved.
- **Quotas.** At most 12 sessions per network and 200 in all. coturn counts sessions per username (`user-quota`), and a network has one username an hour, so asking for more credentials doesn't get it any more of the relay. For each connection that needs the relay, a browser opens one session per TURN address (UDP and TCP) and network interface. Each session holds one relay port, so the relay port range (41 ports by default, `TURN_MIN_PORT`-`TURN_MAX_PORT`) is a further limit: widen it, in the firewall and the hosting company's too, for more relayed connections at once. The lanes' relay has quotas of its own: 21 sessions per network (`TURN_LANE_USER_QUOTA`, three transfers' lanes) and as many in all as it has relay ports (`TURN_LANE_MIN_PORT`-`TURN_LANE_MAX_PORT`, 200 by default; the installer gives servers under 3 GB of memory 100, under 1.5 GB 40, since Docker runs a process of about 1.7 MB for each published port). It shares the bandwidth queue: both relays together stay within `TURN_BANDWIDTH`. Without the queue, the lanes' relay isn't started.
- **Lifetime.** A session lasts 5 minutes unless the browser refreshes it (`max-allocate-lifetime=300`; coturn 4.19 applies it even when the browser asks for no particular lifetime). A tab that crashed or lost its network frees its sessions and ports within 5 minutes instead of 10.
- **Full relay.** `./yourfile doctor` asks the relay for a real session with the app's secret, frees it again, and reports when coturn refuses it (486, relay full) or the credentials.
- **Credentials per network.** `/api/config` hands out TURN credentials to one IPv4 address or IPv6 /64 in a burst of 60, then one a second. Past that it still answers, without TURN, so a crowded shared address falls back to direct connections instead of failing.
- coturn doesn't name its software or version in answers (`no-software-attribute`).
- **The secret** comes to the TURN container in its environment, never on coturn's command line, where anyone on the host could read it with `ps`. The entrypoint writes it into a copy of `turnserver.conf` on the container's own `/tmp`, readable only by `nobody`, and removes it from the environment before coturn starts.

**Relay speed** (`web/e2e/relay-bench.mjs`, `tools/netsim`). A data channel is SCTP, whose congestion control works like TCP Reno: its speed falls with the round trip and with any loss, whatever the line's speed. Through the relay a transfer crosses the path to the server twice, so two phones in one home talking through a server a country away see a round trip of around 100 ms. The bench sends between two Chrome pages through coturn (production settings, relay only), with `tools/netsim` between them and coturn adding the delay, random loss and a 43/33 Mbit/s home line with a 100 ms router queue. Middle of three runs, in KiB/s, with one, two, four and eight connections, each a peer connection of its own:

| Path | 1 | 2 | 4 | 8 |
| --- | --- | --- | --- | --- |
| no delay, no loss, no limit (the test machine's ceiling) | 14,900 | | | |
| 100 ms, 0.1% loss | 320 | 550 | 960 | 2,320 |
| 100 ms, 0.5% loss | 141 | 256 | 537 | 1,085 |
| 200 ms, 0.1% loss | 115 | 217 | 467 | 1,045 |
| 100 ms, no random loss (only the queue drops) | 19 | 58 | 2,220 | 2,820 |

One connection at 100 ms and 0.1% loss gets what a phone on a home network sees through the relay (about 300 KB/s). Several connections share the loss between their own congestion windows, so the speed grows almost in step with their number, up to the line. Without random loss, one connection fills the router queue, loses a burst and then mostly sits out retransmission timeouts; from four connections on it runs near the line's speed. Messages of 224 KiB instead of 64 KiB, and a send buffer of 256 KiB or 1 MiB instead of 8 MiB, made no clear difference.

**Lanes** (`web/src/lib/transfer/lanes.ts`). Because of that, a transfer that isn't on the local network opens up to seven more peer connections beside its first, each with one data channel and a congestion window of its own. 1.5 seconds after the recipient accepts, if at least 4 MB are left, the sender offers them through the same signaling as the first connection (`{lane, sdp | candidate | refuse}` messages).

- **Who's at the other end.** Every connection on a page uses one certificate, made once per page (`RTCPeerConnection.generateCertificate`), so each side's DTLS fingerprint is the same on its first connection and its lanes. Each side checks that a lane's remote fingerprint is the first connection's remote fingerprint, and refuses or drops the lane otherwise. In nearby mode the first connection's fingerprints are the ones the verification code was made from, so a lane can only come from the device whose code was compared. In link mode each lane also has its own encryption keys from the link key (directions `0x100 + lane` and `0x200 + lane`), like the first connection's.
- **Parts.** The recipient says in its Accept that it takes parts (`ACCEPT_PARTS`). The sender then sends `Part` frames, chunks numbered across the whole transfer, on whichever open connection has the least waiting. How much a connection may hold unsent follows its measured speed: about a third of a second's worth with lanes (128 to 512 KB), so that little waits behind a connection that slows down, and a second's worth on its own (256 KB to 8 MB). The recipient puts them back in order (at most 512 chunks ahead), writes them, and finishes as soon as every byte is in, without waiting for End. Every 4 parts that arrive, it acknowledges with a report: the bytes that have arrived in all, and how many parts have come in on each connection. `Ack` grows from `[u32 chunks][f64 bytes]` to `[u32 chunks][f64 bytes][f64 arrived][u8 n][n × (u8 connection, u32 parts)]`, connection 0 being the first; a sender older than 0.6.3 reads the first 12 bytes and ignores the rest, and a recipient older than 0.6.3 sends 12, which a newer sender takes as no report.
- **Keeping it moving.** One part held up on a connection holds up everything written after it, so a connection holds little unsent (above), and a part still waiting in a connection's buffer goes again on an idle connection if it would arrive at least half a second sooner there: when a lane opens, when the window of 256 chunks is full, and at the end. If nothing is written for 1.5 seconds, the oldest 8 chunks the recipient waits for go again on another connection. Connections are ordered, so the report tells the sender exactly which parts each one has delivered (the first that many it sent there), and neither of these sends a part that has already arrived; each part goes again at most once from a buffer, and a part that arrives twice is ignored. Going again sooner, once a part was late by a few round trips (measured with `getStats`), was tried and left out: SCTP gets most losses back by itself in that time, so the copies mostly arrived after the originals, took the lanes' room, and cost speed (below). A lane that doesn't open within 15 seconds, or is disconnected for 3, is dropped, and its undelivered parts go again on the others. The first connection alone still carries a transfer to the end. On the local network there are no lanes.
- **Tests.** `web/test/transfer.test.ts` (`npm run unit`, part of `make test`) runs the sender and the recipient against simulated connections with a speed, a delay and stalls: the old and new `Ack` read each other; parts that arrive early count towards the speed but not the progress; a lane that stalls for 10 seconds holds the transfer up for under 2.5 seconds, with a few percent sent twice (a quarter with a recipient older than 0.6.3, which doesn't report); nothing stalling, next to nothing goes twice; a lane that goes away takes nothing with it. `web/e2e/recover.mjs` checks that the speed both sides show falls to zero while the network is cut.
- **Through the relay.** A lane uses only direct paths (STUN), unless the first connection goes through the relay at either end: then it may also use a second relay of its own (`TURN_LANE_URLS`, a second coturn in the TURN container), so lanes never take the relay ports and per-network sessions that first connections need. Lanes are a bonus: when that relay is full, they just don't open.

With the app itself (`web/e2e/lanes-bench.mjs`: nearby mode, relay only, the same netsim path as above, middle of three runs, KB/s; measured with 0.6.0, and 0.6.3 below):

| Path | One connection | With lanes |
| --- | --- | --- |
| 100 ms, 0.1% loss (32 MB) | 261 | 1,562 (×6.0) |
| 100 ms, 0.5% loss (24 MB) | 138 | 807 (×5.9) |
| 100 ms, no random loss | 915 | 1,548 (×1.7) |
| no delay, no loss (the test machine's ceiling) | 2,185 | 2,138 |

**Steadiness** (the same bench, 0.6.2 against 0.6.3, with lanes; 24 MB, 16 MB at 200 ms; middle of three runs by speed). Taken from the recipient's progress bar, bytes written in order, per second: the longest stall is the longest run of seconds below a tenth of the median second, the variation is the coefficient of variation of the seconds, and sent twice is the bytes of parts sent more than once, against the file's size.

| Path | Speed, KB/s | Longest stall | Variation | Sent twice |
| --- | --- | --- | --- | --- |
| 100 ms, 0.1% loss | 1,365 → 1,534 | 3 s → 2 s | 2.17 → 0.57 | 42% → 3% |
| 100 ms, 0.5% loss | 720 → 849 | 3 s → 1 s | 0.84 → 0.52 | 50% → 4% |
| 100 ms, no random loss | 1,172 → 1,510 | 2 s → 3 s | 1.37 → 2.18 | 46% → 17% |
| 200 ms, 1% loss | 147 → 299 | 4 s → 2 s | 2.03 → 0.85 | 174% → 15% |

Most of the difference is what no longer goes twice: 0.6.2 let the first connection queue 8 MB before the lanes opened and then sent much of it again on them, and copied parts that had already arrived, and those copies took the lanes' room. Without random loss the router queue drops bursts across all the connections at once, so the written bytes still come in steps. The speed shown on screen, from what arrives, varied about half as much as before on every path (0.46 to 0.87 before, 0.22 to 0.47 after). Sending again sooner (once a part was late by four times its usual time, or two round trips, at least 0.8 s) gave 1,536, 635, 1,822 and 189 KB/s, with 7%, 40%, 17% and 73% sent twice, and no shorter stalls overall. On the local network, a nearby transfer between two pages on one machine ran at the same speed before and after (about 6.5 MB/s, within the runs' spread).

 Real traffic doesn't produce IP fragments: WebRTC keeps its packets around 1,200 bytes and the relay adds 4 to 36 bytes, well under the usual 1,500-byte MTU. But a relay passes on whatever a client sends it, so someone with a credential could make the server send large, fragmented UDP, which hosting companies such as OVHcloud treat as an attack. The TURN network's bridge has a fixed name (`yf-turn`), and an nftables table of this project's own, `inet yourfile_here`, drops UDP coming out of it that is a fragment or larger than 1,500 bytes (connection tracking reassembles fragments first, so the length rule catches an oversized datagram either way; its counters show how many). `yourfile-here-firewall.service` loads it at boot, after `nftables.service` and again whenever that restarts. Install and update set it up, uninstall removes it, and `doctor` checks it and shows the counter. Nothing else in the firewall is touched.

## Server configuration

The installer writes these into `.env`. Flags or environment variables:

| Variable | Flag | Default | Purpose |
| --- | --- | --- | --- |
| `ADDR` | `-addr` | `:8080` | Listen address |
| `CODE_LENGTH` | `-code-length` | `5` | Characters in a share code (31-character alphabet, no 0/o/1/l/i) |
| `LINK_GRACE` | `-link-grace` | `2m` | How long a link waits for its sender after the sender's connection drops, and how long after a start the server holds recipients of links it doesn't know yet (negative: not at all) |
| `MAX_CONNECTIONS` | `-max-connections` | `3000` | Open WebSocket connections at most, links and nearby together (about 45 KB of memory each) |
| `MAX_CONNECTIONS_PER_NETWORK` | `-max-connections-per-network` | `64` | Open WebSocket connections per IPv4 address or IPv6 /64 (the nginx site allows one visitor as many) |
| `ICE_SERVERS` | `-ice-servers` | Cloudflare's STUN server | JSON array of static `RTCIceServer` objects sent to browsers |
| `TURN_URLS` | `-turn-urls` | none | Comma-separated TURN URLs; each browser gets fresh credentials for them |
| `TURN_SECRET` | `-turn-secret` | none | Secret shared with coturn (`static-auth-secret`) |
| `TURN_TTL` | `-turn-ttl` | `1h` | How long an issued TURN credential can start relay sessions |
| `TURN_LANE_URLS` | `-turn-lane-urls` | none | Comma-separated TURN URLs of the relay for transfers' lanes; sent as `laneServers` with the same credentials |
| `P2P_RELAY_URLS` | `-p2p-relay-urls` | none | Comma-separated addresses of the relay for apps (an iroh relay, `https://…`); sent as `p2pRelays` (docs/PROTOCOL.md, "Between two apps"). `sudo ./yourfile p2p` sets these four |
| `P2P_RELAY_QUIC_PORT` | `-p2p-relay-quic-port` | none | Its UDP port for QUIC address discovery, sent as `quicPort` |
| `P2P_RELAY_CERT` / `P2P_RELAY_CERT_B64` | `-p2p-relay-cert` / `-p2p-relay-cert-b64` | none | Its certificate when it has one of its own (a PEM file, or DER in base64), sent as `cert`: apps trust it for that relay alone |
| `P2P_RELAY_AUTH_TOKEN` | none | none | The token the relay asks `POST /api/p2p/relay-auth` with (`Authorization: Bearer …`) whether to let an app in: yes for keys of devices in nearby mode now or in the last 10 minutes. Without it, the server answers no one |
| `CLIENT_IP_HEADER` | `-ip-header` | none | Trusted header with the client IP, e.g. `X-Real-IP` |
| `ALLOWED_ORIGINS` | `-origins` | same host only | Extra WebSocket origin patterns, comma-separated |
| `PUBLIC_URL` | `-public-url` | the address each request came to | The site's public address, like `https://yourfile.here`, for link previews (the containers set it from `DOMAIN`) |
| `DEBUG` | `-debug` | off | Verbose logging |

`-version` prints the version; `-healthcheck` probes the local server (used by the container's health check). `GET /healthz` reports the version, open links, connected link recipients and nearby devices.

Built-in limits, where a network is an IPv4 address or an IPv6 /64 (one household or phone usually gets a whole /64):

- 2,000 open links per server, 20 per network, 16 recipients per link; 30 wrong share codes per network in 10 minutes.
- 50 nearby devices per network group, 20 per room, 8 per pair key; 20 wrong pairing or room codes per network in 10 minutes.
- Per connection: 64 KB per signaling message, 40 signaling messages a second (bursts of 200) and 512 KB a second (bursts of 2 MB), 2 other messages a second (bursts of 20). A connection past that is closed. A message for a connection that can't keep up is dropped rather than closing it, so nobody can get someone else disconnected by flooding them.
- TURN credentials per network in a burst of 60, then one a second.

## Containers

`docker-compose.yml` runs two services (three with the relay for apps), each read-only, without Linux capabilities, with memory and process limits, on its own network:

- `app`: published only on `127.0.0.1:${APP_PORT}`.
- `turn`: `yourfile-here-turn:latest`, which is `coturn/coturn:4.19` plus `tc` and without the file capability on `turnserver` (`deploy/turn.Dockerfile`), with `deploy/turnserver.conf`; the secret (through the environment, see above), public IP, realm, relay ports and bandwidth (`TURN_BANDWIDTH` in Mbit/s, `TURN_MAX_BPS` in bytes per second) come from `.env`. It starts as root with `NET_ADMIN`, `SETUID` and `SETGID` only to set up its bandwidth queue, then drops to `nobody`. It runs two coturns: the main one on 3478 and the lanes' one on `TURN_LANE_PORT` (3479, UDP only) with its own relay ports; its log lines start with `lanes:`. The container stops (and Docker starts it again) if the main one stops; the lanes' one is started again by itself.
- `p2p` (only with `COMPOSE_PROFILES=p2p` in `.env`, which `sudo ./yourfile p2p` sets): the relay for apps, the public image `n0computer/iroh-relay` at a pinned build, with `deploy/iroh-relay.toml`, as an unprivileged user that owns only its key. It serves the relay over TLS on `P2P_PORT` (3340, TCP) with a self-signed certificate for `TURN_DOMAIN` from `/etc/ssl/yourfile-here/` (the app hands it to the apps, which trust it for that relay alone), and QUIC address discovery on `P2P_QUIC_PORT` (7842, UDP). It shares the app's network to ask it which apps may come in (`access.http`, with `P2P_RELAY_AUTH_TOKEN`), takes at most 25 MB/s from each, and logs warnings and errors only, which carry no addresses.

## Installing without the installer

1. Cloudflare: `yourfile.here` as an A record to the server, Proxied, SSL/TLS mode Flexible (or Full (strict), see below); `turn.yourfile.here` as an A record to the server, DNS only.
2. `cp .env.example .env`, set `PUBLIC_IP` and `TURN_SECRET` (`openssl rand -hex 32`), then `docker compose up -d --build`.
3. Copy `deploy/nginx/site.conf.template` to `/etc/nginx/sites-available/yourfile.here`, replace `__DOMAIN__`, `__APP_PORT__`, `__SITE_CONN__` (a fifth of nginx's `worker_processes` × `worker_connections`) and `__VISITOR_CONN__` (64), symlink it into `sites-enabled`, then `sudo nginx -t && sudo systemctl reload nginx`. On a server without IPv6, delete the `listen [::]:80;` line. For Full (strict), add `listen 443 ssl;`, `ssl_certificate` and `ssl_certificate_key` (a Cloudflare Origin Certificate) between `# BEGIN tls` and `# END tls`.
4. Open `3478/tcp`, `3478/udp` and the relay range in the firewall.

The nginx site restores visitors' real IPs from `CF-Connecting-IP`, trusting it only from Cloudflare's address ranges, and passes them to the app as `X-Real-IP`. It proxies the WebSockets under `/ws` and must not redirect port 80 to HTTPS: with Flexible, Cloudflare already does that and a redirect would loop.

It also lets only Cloudflare in: anyone else connecting to the server for this site, which they can, since the TURN name gives its address away, gets the connection closed without an answer (`return 444`), except requests from the server itself, which the installer and `doctor` use. `doctor` checks this, and that the server's list of Cloudflare's addresses is still current: visitors coming through an address Cloudflare added since would be turned away until `./yourfile update` refreshes it.

nginx is shared with the server's other sites, and every connection this site holds is one they can't have. So the site has at most `__SITE_CONN__` requests in flight, set by the installer so it never holds more than 40% of the connections nginx can (at two per request: the visitor's and the one to the app), and one visitor at most 64 sockets. Past either, nginx answers 429, and logs it only at the `info` level, so a flood doesn't fill the error log either.

### Flexible and Full (strict)

With Flexible, the hop from Cloudflare to the server is plain HTTP. Files and keys never cross it, but the app's JavaScript does, and the encryption is only as trustworthy as that JavaScript. Full (strict) closes that gap.

Given a Cloudflare API token (`CF_API_TOKEN`, or pasted during install), the installer:

1. checks the token can see the zone, make origin certificates and change SSL settings, and that nothing but nginx holds port 443;
2. makes an ECDSA key on the server (`/etc/ssl/yourfile-here`, root only) and sends Cloudflare only a certificate request; Cloudflare's Origin CA returns a 15-year certificate for the domain;
3. adds `listen 443 ssl` and the certificate to the site, between `# BEGIN tls` and `# END tls`, then `nginx -t` and a reload (if nginx refuses, the site stays on port 80 only);
4. checks that the server answers HTTPS for the domain and that the site works from the internet, switches Cloudflare to Full (strict) and Always Use HTTPS, checks again for up to a minute, and switches back to the previous mode if it fails.

Port 80 keeps serving the site, so switching Cloudflare back to Flexible never breaks it. The token is passed to curl on stdin and never stored. `sudo ./yourfile https` does the same for an existing install.

### TURN over TLS

Some networks only let HTTPS-looking traffic out. To add `turns:` on 5349, get a certificate for the TURN domain (it is DNS only, so Let's Encrypt works), mount it into the coturn container, replace `no-tls` with `cert=` and `pkey=` lines in `deploy/turnserver.conf`, publish `5349`, and add `turns:turn.yourfile.here:5349?transport=tcp` to `TURN_URLS`.

## Project layout

```
yourfile             the installer and management command
VERSION              the release version, embedded in the app and binary
server/              Go server: signaling, static files, security headers
  hub.go             link mode: rooms, codes, tombstones, taking links back, relay
  limits.go          connection caps, message rates, wrong-code counts
  lobby.go           nearby mode: network groups, pairing, rooms, relay
  ice.go             ICE config and short-lived TURN credentials
  preview.go         link previews: the Open Graph tags in each page, in its language
  public/            build output of web/ (embedded, not committed)
web/
  sw.js              service worker template (the build fills in version and files)
  public/            manifest, icons, the link previews' picture (og.jpg, from scripts/og-image.mjs)
  src/components/    app shell, tabs, slot, dialogs, device tiles
  src/lib/transfer/  protocol, flow control, lanes, save targets, ZIP writer
  src/lib/link/      link mode sender and receiver
  src/lib/nearby/    lobby client, sessions with verification codes, names, offline links
  src/pages/         the app (Home, Nearby, This device, About) and the receive screen
  src/lib/update.ts  finds new versions and reloads into them when nothing would be cut off
  src/lib/i18n.ts    t() and the language: detection, catalogs, numbers and plurals
  src/lib/preview.ts what link previews say, translated with the rest (the build writes og.json)
  src/lib/relay.ts   this device's own relay: settings, how connections use it, Test, setup links
  src/i18n/          translations, one catalog per language (checked by scripts/i18n.mjs)
  test/              unit tests of the transfer protocol (scripts/unit.mjs builds and runs them);
                     vectors.test.ts makes protocol/vectors/ and checks it
  e2e/               end-to-end tests in real browsers
app/core/            the native app's Rust core: the protocol (checked against protocol/vectors/),
                     the transfer, the connection (webrtc-rs), link mode, nearby mode and Connect offline
app/cli/             yourfile-cli: the core from a terminal, which e2e/native.mjs runs against browsers
app/ui/              the app's interface (Flutter: Android, Linux, Windows, macOS), and app/ui/rust, its bridge to the core
protocol/vectors/    worked examples of the protocol (docs/PROTOCOL.md), shared by web/ and app/
deploy/              coturn config and the nginx site template
tools/netsim/        a path with delay, loss and a line speed, for web/e2e/relay-bench.mjs and lanes-bench.mjs
docker-compose.yml   app + coturn, hardened and isolated
.github/workflows/   tests on every push (ci.yml), the app's interface and an APK to try when the app
                     changes (app.yml), releases on version tags (release.yml)
```

## Releasing

1. Change `VERSION` (for example to `0.3.0`) and commit. It's the version shown in **About** and by `./yourfile version`.
2. Tag and push: `git tag v0.3.0 && git push origin v0.3.0`. Or, on GitHub, open **Releases → Draft a new release**, type `v0.3.0` as a new tag on `main`, and publish.

The release workflow checks that the tag matches `VERSION`, bundles the source with the installer, builds the Android app (an APK per kind of processor, a universal one, and an AAB for Google Play when the repository has the release key), and publishes a GitHub Release with checksums. Servers build from the source themselves: they pick a release up with `sudo ./yourfile update`.

It then builds the app for Android and adds to the same release four APKs, `arm64-v8a` (today's phones), `armeabi-v7a` (old ones), `x86_64` (emulators, a few tablets) and `universal` (all three in one), and the bundle Google Play takes (`.aab`; see `app/ui/README.md`). The app's version is `VERSION` too. The APKs have **Check for updates** (This device), which asks GitHub's API for the releases and offers the newest newer APK; those of a pre-release see pre-releases too. The bundle has no such check: Play updates the app. They're signed with the key in the repository's secrets: `ANDROID_KEYSTORE` (the keystore file in base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Android installs an update only over an app signed with the same key, so that key is made once and kept; without the secrets the APKs are signed with a key that lasts one build, their names say so (`…-debug-key.apk`), and there is no bundle. For links to open in the app, the server is told the same certificate's fingerprint (`ANDROID_APP_FINGERPRINTS` in `.env`).

The same release gets the app for computers, each built on its own system (`app/ui/tool/build-desktop.sh`): `…-linux-x64.tar.gz`, `…-windows-x64.zip` and `…-macos.zip` (one app for both kinds of Mac). They have Check for updates too, and none is signed with a developer's certificate, so Windows and macOS ask before opening one the first time. When every job is through, `SHA256SUMS` is written once more over all the files the release has.

## Roadmap

- The native app (`app/`): a Rust core and a Flutter interface, speaking `docs/PROTOCOL.md` with browsers, and QUIC between apps. The core does links, nearby mode and Connect offline with browsers and between apps, with lanes, and QUIC between two apps on one network (found by mDNS) and over the internet (through the relay for apps, with hole punching); the Android app has all of it, with what a phone adds (shared content, links that open in it, transfers in the background, files read in place). Next are trying it on phones and real home and mobile networks, then iOS
- QR codes for pairing codes and rooms (share links and Connect offline already have them)
- Streaming downloads in Firefox and Safari through a service worker
