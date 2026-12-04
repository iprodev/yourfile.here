# yourfile.here protocol, version 1

What a client needs to speak to the server and to the other device, so that one not written in this repository's TypeScript (the app's Rust core, `app/`) can send to and receive from the web app. It describes what the web app does today; where the two differ, the web app wins and this document is wrong.

`protocol/vectors/` holds worked examples made by the TypeScript code itself (`web/test/vectors.test.ts`): frames, acknowledgements, offers, encryption and the short code. That test fails when the code no longer makes the same bytes, and the app's core checks itself against the same files, so the two can't drift apart unnoticed. To change the protocol on purpose, change this document and the code, then remake the vectors with `UPDATE_VECTORS=1 npm --prefix web run unit`.

Byte order is big-endian throughout. "base64url" is RFC 4648 §5 without padding.

## Two modes

- **Link**: a sender gets a short link, `https://yourfile.here/<code>#<key>`. Whoever opens it receives. `code` is 5 characters from `23456789abcdefghjkmnpqrstuvwxyz` (the server's `CODE_LENGTH`; a client accepts 3 to 12); `key` is 16 random bytes in base64url (22 characters). The key is after the `#`, so it never reaches the server; the file is encrypted with keys made from it (below), on top of the connection's own DTLS.
- **Nearby**: devices on one network (or paired, or in a room) see each other, and one sends to another. Nothing on top of DTLS; instead both screens show a six-digit code made from both connections' certificates, which people compare (below).

Both end up in the same place: a WebRTC connection between the two devices, one data channel carrying the transfer's frames, and up to 7 more connections ("lanes") on a slow path. Nearby mode also works with no server at all, between two devices that show each other a code (Offline mode, below). Two apps use QUIC instead, and find each other by themselves on one network (Between two apps, below).

## The server

Everything goes to the site's own address (`https://yourfile.here`, or a copy's). A WebSocket from outside a browser sends no `Origin` header, or the site's own; any other origin is refused. Messages both ways are JSON objects with a `type`, at most 64 KiB. The server charges every message against a per-connection budget and closes the socket (policy violation) when it runs out, so a client sends signals as they come and pings no more than every 20 seconds (`{"type":"ping"}`, answered `{"type":"pong"}`). A socket silent for 45 seconds is dead: make a new one.

### ICE servers

`GET /api/config` returns `{"iceServers": [...], "laneServers": [...]}`, both lists of `RTCIceServer` (`urls`, and `username`/`credential` for TURN). `iceServers` is STUN and the site's TURN relay; `laneServers` (absent when there is none) is the second relay that only lanes use, so lanes never take the places main connections need. Apps also find their own relay there, `p2pRelays` (Between two apps, below). TURN credentials expire (they are time-limited, signed by the server): fetch them again for a new connection when the last fetch is over 5 minutes old. They go only to a device in a link or in nearby mode now: the request names the sessions it has open in `X-Yourfile-Session`, each as the server gave it, `nearby <id> <token>` (the `welcome`), `sender <code> <token>` (the `room`) or `receiver <code> <peer> <token>` (the `joined`), separated by commas, newest first; the server looks at the first four. Without one that's open, `iceServers` has STUN alone and there's no `laneServers`; `p2pRelays` come either way, and so does `"relay": true` when the site has a relay, so that a connection whose first list was asked for before a session was open still waits for the relay instead of giving up as if there were none.

### Link mode: `GET /ws?role=…`

Sender: `/ws?role=sender`. The server answers `{"type":"room","code":"…","token":"…","peers":[]}`. `token` lets the sender take the same link back after its socket drops (`/ws?role=sender&code=<code>&token=<token>`; then `peers` lists the recipients still there). Then, per recipient:

- `{"type":"peer-joined","peer":"<id>"}` / `{"type":"peer-left","peer":"<id>"}`
- `{"type":"signal","from":"<id>","data":{…}}` from a recipient; the sender sends `{"type":"signal","to":"<id>","data":{…}}`.
- `{"type":"stop"}` from the sender ends the link at once (Stop sharing). So does `POST /api/link/end` with form fields `code` and `token`, for a page that is closing.

Recipient: `/ws?role=receiver&code=<code>`, or after a drop `&peer=<id>&ptoken=<token>` to keep its place. The server answers `{"type":"joined","peer":"<id>","token":"…"}`, or one of `gone` (no such link, or it ended), `full`, `limited` (too many wrong codes from this network), `wait` (the server has just restarted and the sender may come back; a `joined` follows if it does). Later: `sender-away` (the sender's socket dropped), `sender-back`, `sender-left` (the link ended). A recipient sends `{"type":"signal","data":{…}}` without `to`.

### Nearby mode: `GET /ws/nearby`

On open the client sends `{"type":"hello","name":"…","device":"desktop|mobile|tablet","platform":"…","tag":"…","pairKeys":[…],"v":1,"caps":[…]}`, and after a dropped socket also the `id` and `token` it was given, to keep its id. `platform` is one of `iphone ipad android mac windows linux chromeos`; `tag` is random per start, so the same device seen twice is recognised; `v` and `caps` are what the client speaks (see Versions). The server answers `{"type":"welcome","peer":"<id>","token":"…"}` and keeps sending `{"type":"peers","peers":[{"id","name","device","platform","tag","via":["network"|"paired"|"room"],"room","v","caps","pairs"}]}`, with each device's `v` and `caps` as it said them (left out when it said none), and in `pairs` the pairing ids it shares with the device that gets the list (Pairing, below).

Other messages: `rename` (`name`), `pair-keys`, `pair-start` / `pair-cancel` / `pair-join` (`code`, six ASCII digits) answered with `pair-code` (`code`, `expiresIn`), `pair-match`, `paired` (`key`, `name`) or `pair-error`, then `pair-signal` and `pair-done` (Pairing, below); `room-create`, `room-join` (`code`), `room-leave`, answered with `room` or `room-error`. A transfer's setup goes as `{"type":"signal","to":"<id>","data":{…}}` and arrives as `{"type":"signal","from":"<id>","data":{…}}`.

### Pairing

Two devices pair once, with a six-digit code one of them shows and the other types; from then on they see each other on any network. Each keeps its pairings, an id and a secret for each, and says the ids in its hello and in `pair-keys` (`pairKeys`, each 64 lower-case hex digits): the server puts devices that say the same id in touch (`via` has `paired`) and lists the ids they share (`pairs`).

One device sends `pair-start` and gets `{"type":"pair-code","code":"123456","expiresIn":300}`; `pair-cancel` takes the code back. The other sends `{"type":"pair-join","code":"123456"}`, or gets `pair-error` with a reason to show (a wrong code counts against its network, see Limits in `docs/ARCHITECTURE.md`).

When both say `pair2` in `caps`, the server only matches them: each gets `{"type":"pair-match","peer":"<id>","name":"…","role":"owner"|"joiner"}` (the owner is the one that showed the code), and for 3 minutes each may send the other `{"type":"pair-signal","to":"<id>","data":{…}}`, which arrives as `{"type":"pair-signal","from":"<id>","data":{…}}` and goes to nobody else. `pair-done` ends that sooner; one of the two that leaves before then is reported to the other as `{"type":"pair-ended","peer":"<id>"}`. In `data`, bytes are base64url without padding:

1. The owner makes an ECDH key pair on P-256 and a random 32-byte nonce, and sends `{"pair":"commit","commit":…}`: SHA-256 of its public key (65 bytes, uncompressed) followed by its nonce.
2. The joiner, given that, makes its own and sends `{"pair":"key","key":…,"nonce":…}`.
3. The owner, given that, sends its own the same way. The joiner checks it against the commitment.
4. Both make the code to compare: `SHA-256("yourfile.here/pair-code/v1|" + ownerKey + joinerKey + ownerNonce + joinerNonce)` (the text in UTF-8, keys and nonces as bytes), its first four bytes as a u32 modulo 1 000 000, six digits shown as `123 456`. The secret is `HKDF-SHA256(ikm = the ECDH shared secret (x, 32 bytes), salt = SHA-256(ownerKey + joinerKey + ownerNonce + joinerNonce), info = "yourfile.here/pair/v1 secret")`, 32 bytes, and the pairing's id `HKDF-SHA256(ikm = secret, salt = none, info = "yourfile.here/pair/v1 id")` as 64 lower-case hex digits.
5. People compare the codes, and each device sends `{"pair":"confirm"}` once its person confirms, or `{"pair":"cancel"}`. A device that has confirmed and heard the other's confirmation keeps the id and the secret, sends `pair-done`, then `pair-keys` with the new id among the rest.

Anything else, out of turn or malformed, ends it with `cancel`. The owner commits to its key and nonce before it sees the joiner's, and the joiner sends its own before it sees the owner's, so nobody in the middle (the server, say) can choose what either screen shows: one that put itself between the two has one chance in a million that their codes match. The secret never leaves the two devices; the server sees only the id, which can't be turned back into it. Worked examples: `protocol/vectors/pairing.json`.

With a device that doesn't say `pair2` (the web app and the app before 0.15.0), the server pairs the two as it used to: it makes up the id itself and sends both `{"type":"paired","key":"…","name":"…"}`. Such a pairing has no secret, so nothing from it is taken without asking (From a paired device, below).

A device "near" this one is one listed with `via` containing `network`: on the same network as far as the server can tell.

## The connection

The sending side always makes the WebRTC offer. Signals (`data` above) are:

- `{"sdp":{"type":"offer"|"answer","sdp":"…"}}`, with `"retry":true` on an offer that restarts ICE to try again for a direct path rather than to bring in the relay, and with `"v"` and `"caps"` beside it: what the client that made the description speaks (see Versions). The side that made the first offer may always make a `retry` offer; the other side only once the first has said `retry` in its `caps`. Which side of DTLS each device is on (`a=setup`) is settled by the first offer and answer and holds for the connection's life: an answer to a later offer, whichever side made it, says the side its device already has (`passive` from the device that made the first offer, when the first answer said `active`);
- `{"candidate":{…RTCIceCandidateInit…}}`, or `{"candidate":null}` at the end of gathering (trickle ICE);
- in nearby mode every signal also carries `"sid"`, the transfer's id, chosen by the sender; a new `sid` with an offer is a new transfer. Lane signals (below) carry `"lane"`;
- in nearby mode, `{"gone":true}`: the transfer is over on the side that sends it. A side sends it when it ends a transfer the other side doesn't know has ended: it stopped it, declined it (after its Decline frame), or gave up on it; not after Done, nor after the other side's Decline or `gone`. It also answers so to any signal for a transfer it has ended (keeping the last 64 such `sid`s), other than `gone`: a sid it has ended never starts a new transfer, not even with an offer (the other side bringing back a connection that went quiet makes one). A side that gets `gone` ends that transfer: a request still waiting for its receiver's answer goes away; one under way has stopped. The data channel closing says much the same, but not over a connection that has gone quiet, and it usually comes first: to tell the other side stopping from a connection breaking, the web app gives a channel that closes before the end 2 seconds for a `gone`. A client that doesn't know `gone` ignores it.

Relays come in late. A connection starts with STUN only (and a relay of the person's own, if they set one). If it hasn't connected 4 seconds after the answer, and no address pair is getting answers (between near devices: is still being tried; through a relay of one's own: is still being tried, for up to 20 seconds), the offering side adds the site's TURN servers and restarts ICE; the answering side, given that restart offer, adds them too. 20 seconds after that a connection that hasn't connected has failed. Once connected, a connection that drops is restarted by the offering side every 5 seconds for up to 2 minutes; the data channel and the transfer wait meanwhile.

To a device that isn't near, a client sends no candidate of its own local addresses: host candidates are dropped unless they are `.local` names, and a server-reflexive candidate's `raddr`/`rport` become `0.0.0.0 0` (or `:: 0`).

**One certificate.** All of a device's connections in a transfer use one DTLS certificate (ECDSA P-256): the lanes check that their other end has the same certificate fingerprint as the main connection's, and nearby's short code is made from the fingerprints. A fingerprint is written as in SDP's `a=fingerprint`: the hash name in lower case, a space, the hash in upper-case hex pairs joined by colons (`sha-256 AB:CD:…`).

## Data channels

One reliable, ordered channel per transfer, opened by the sender: label `file` (link mode) or `nearby` (nearby mode). Every message is binary. Its first byte is the frame type:

| Type | Name | Direction | Payload |
|---|---|---|---|
| `0x00` | Hello | sender → | 16-byte salt (link mode only, never sealed) |
| `0x01` | Offer | sender → | UTF-8 JSON (below) |
| `0x02` | Chunk | sender → | file bytes |
| `0x03` | End | sender → | none |
| `0x04` | Part | sender → | u32 chunk number, then file bytes |
| `0x10` | Accept | ← receiver | one byte of flags: `0x01` = it takes Parts |
| `0x11` | Ack | ← receiver | below |
| `0x12` | Done | ← receiver | none |
| `0x13` | Decline | ← receiver | none |
| `0x20` | Commit | both | 32 bytes (nearby only, never sealed) |
| `0x21` | Reveal | both | 32 bytes (nearby only, never sealed) |
| `0x22` | Proof | sender → | 32-byte pairing id, then a 32-byte HMAC (nearby only; From a paired device, below) |

Unknown types are ignored.

### Offer

`{"files":[{"name","size","type","lastModified"}],"text":"…"}`. `name` is a file's name, or for a file in a folder its path with `/` (`Photos/2026/a.jpg`). `size` is a whole number of bytes; `lastModified` is milliseconds since 1970; `text` is a message, with or without files. At most 1000 files and 20 000 characters of text, and the whole frame must fit in one message (the peer's SCTP limit less 64 bytes). A receiver cleans every path before using it (`cleanFilePath`: drops empty, `.` and `..` parts, replaces control characters, `/` and `\` in a part with `_`, trims each part to 200 characters, keeps at most 16 parts) and refuses an offer whose sizes aren't safe integers or add up to more than 2^53 − 1. An offer with no files is a message: the receiver answers Done at once.

### The transfer

```
sender                                   receiver
  Offer  ───────────────────────────────►
         ◄─────────────── Accept(0x01)   (or Decline)
  Part 0, Part 1, … ────────────────────►
         ◄────────────────────────── Ack  (now and then)
  End  ─────────────────────────────────►
         ◄───────────────────────── Done
```

The files' bytes, in the offer's order, are cut into chunks of at most `min(65536, maxMessage − 64)` bytes (at least 1024), where `maxMessage` is the peer's SCTP limit. A chunk never spans two files; an empty file has none. Chunks are numbered from 0 across the whole transfer.

A receiver that sets flag `0x01` in Accept gets **Part** frames: the chunk number, then its bytes. Parts can arrive out of order (they also come over lanes) and more than once (the sender sends one again that seems stuck). The receiver writes them in order, keeps those that come early, at most 512 chunks ahead of what it has written, ignores ones it already has, and is done when every byte has arrived, even before End. Without the flag the sender sends **Chunk** frames, in order, on this channel only. End means every chunk has been sent at least once.

**Ack**: `[u32 chunks][f64 bytes]`, the chunks written in order and their bytes, then from 0.6.3 a report: `[f64 arrived][u8 n]` and `n` × `[u8 channel][u32 parts]`, the bytes that have arrived (written, or waiting for an earlier chunk) and the Parts that have come on each channel, duplicates included (the main channel is 0, lanes by their number). Since every channel is ordered, that count tells the sender which of the parts it sent on a channel have arrived. A receiver acknowledges every 16 Chunks; with Parts, after every 4 arrivals or 4 chunks written. A sender reads the first 12 bytes and ignores a report it doesn't understand. It keeps at most 256 chunks unacknowledged.

The sender sends each part once, and again only when it seems stuck behind others on a channel that has stalled; how it decides is its own business, but it must not make a receiver hold more than 512 chunks ahead.

### Link mode: encryption

The sender sends **Hello** with a random 16-byte salt once the channel has been open for a moment (see The first message on a channel, below). Both sides derive the session key:

```
session = HKDF-SHA256(ikm = link key, salt = salt, info = "yourfile.here/v1 session") → 16 bytes, AES-128-GCM
```

Every frame after Hello, both ways, is sealed: AES-128-GCM with that key, no associated data, the 12-byte nonce `[u32 direction][u64 counter]`. Directions: sender → receiver 1, receiver → sender 2; on lane `n`, `0x100 + n` and `0x200 + n`. Each direction's counter starts at 0 and goes up by one per frame, so a frame that is lost, repeated or reordered fails to open, and the connection fails. A wrong key shows as the first sealed frame (the Offer) failing to open. A sealed frame is its plaintext's length plus 16.

### Nearby mode: the short code

Frames go in the clear (DTLS encrypts the channel). Before anything else, each side picks a random 32-byte nonce and commits to it:

1. The sender sends **Commit**: SHA-256 of its nonce.
2. The receiver, given that, sends its own Commit, then **Reveal**: its nonce.
3. The sender, given the receiver's Commit, sends Reveal too. Each side checks the other's nonce against its commitment (a mismatch means tampering: stop).
4. Both compute `SHA-256("yourfile.here/sas/v1|" + offererFingerprint + "|" + answererFingerprint + "|" + offererNonce + answererNonce)` (the text in UTF-8, the nonces as bytes; the offerer is the sender), take its first four bytes as a u32, modulo 1 000 000, as six digits with leading zeros, shown as `123 456`.

The receiver only answers the sender's Commit, never speaks first: a message sent the moment a channel appears can be lost. People compare the two codes; the Offer follows.

**From a paired device.** A client may take what a device it's paired with offers without asking anyone (the web app and the app do, unless that's turned off, and the command-line app with `nearby --paired`, which turns down the rest), but only once the sender has proved it's that device: the server's word that two devices are paired isn't enough. A sender that shares a pairing with the receiver (its id is in the receiver's `pairs`, and the sender has its secret), when the receiver says `pair2`, sends **Proof** after Reveal and before the Offer: the pairing's id (32 bytes), then `HMAC-SHA256(secret, "yourfile.here/paired/v1|" + offererFingerprint + "|" + answererFingerprint + "|" + offererNonce + answererNonce)`, the same things the short code is made from. The receiver checks it with that pairing's secret; one it has no secret for, or a wrong one, counts for nothing, and the transfer asks as usual. A Proof holds for that connection's certificates and nonces alone, so it's no use to anyone who sees it. The code is made as always; nobody is waiting to compare it.

**The first message on a channel.** The side that made a data channel (the sender, for a transfer's channel and for each lane) waits 100 ms after the channel opens before its first message on it: a link's Hello, nearby's Commit, a lane's first part. Written at once, that message can travel in one packet with the channel's own opening, and the app's WebRTC driver then hands it out before it has the channel to give it to, and drops it; the transfer never starts. A moment later the message has a packet of its own. (An offline link's two sides say hello again and again until one comes back, so it needs no wait.)

## Lanes

On a path that isn't local (through a relay, or over the internet), a sender with at least 4 MiB still to send opens up to 7 more connections, 1.5 seconds after Accept, if the receiver's Accept had flag `0x01`. Each is a new WebRTC connection with one ordered data channel, label `lane`, made by the sender. Its signals go through the same signaling as the main connection's, each with `"lane": n` (1 to 7): `{"lane":n,"sdp":…}`, `{"lane":n,"candidate":…}`, or from the receiver `{"lane":n,"refuse":true}` when it won't take it (not accepting, or the certificate differs). Candidates follow the description they belong to, never before it.

Both sides check that a lane's other end has the main connection's certificate fingerprint; one that doesn't is dropped. A lane uses STUN only, unless the main connection goes through a relay: then the lanes' relay (`laneServers`), or only the person's own relay when the main connection goes through that. A lane that hasn't opened in 15 seconds is dropped. Lanes carry only Part frames, sender to receiver, sealed in link mode with the lane's own directions. Anything a lane carried that wasn't acknowledged goes again on the others when it closes.

## Offline mode

Two devices on one Wi-Fi or hotspot connect with no server by showing each other a code, as a QR code or as its text. The inviting device makes a WebRTC offer with one data channel, label `yourfile-offline` (ordered, reliable), waits for its addresses (up to 3 seconds) and shows the **invitation**; the other device sets it as the remote description, answers, waits the same way and shows its **answer**; the inviter sets that. No ICE servers are needed (the web app adds a public STUN server when it thinks it's online).

A code is eight fields joined by `|`:

```
YF1 | o or a | ICE ufrag | ICE password | fingerprint | role | mid | addresses
```

`o` is an invitation and `a` an answer. The fingerprint is the certificate's SHA-256, its 32 bytes in base64url. The role is the description's `a=setup`: `p` actpass, `a` active, `s` passive. The addresses are up to 5 `address port` pairs joined by `,`: the description's UDP host and server-reflexive candidates of component 1, local before public, IPv4 before IPv6, a real address before a `.local` name, link-local IPv6 left out. Whoever reads a code checks every field (the ICE strings 4 to 256 characters of `A-Za-z0-9+/`, the mid 1 to 16 of `A-Za-z0-9_-`, each address 2 to 64 of `A-Za-z0-9.:-`, each port 1 to 65535) and rebuilds a session description from it:

```
v=0
o=- 4611731400430051336 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE <mid>
a=msid-semantic: WMS
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 0.0.0.0
a=ice-ufrag:<ufrag>
a=ice-pwd:<password>
a=ice-options:trickle
a=fingerprint:sha-256 <AB:CD:…>
a=setup:<role>
a=mid:<mid>
a=sctp-port:5000
a=max-message-size:262144
a=candidate:<n> 1 udp <2122260223 − (n − 1)> <address> <port> typ host generation 0     (one per address, n from 1)
a=end-of-candidates
```

The data channel is the pair's control channel, and does the server's job for it. Its messages are JSON text:

- `{"t":"hello","name":"…","device":"…","platform":"…","tag":"…","ask":true|false,"channels":true}`: who this is. Sent with `ask` when the channel opens and every 700 ms after (30 times at most) until the other side's hello has come, since a message sent the moment a channel opens can be lost; a hello with `ask` is answered with one without.
- `{"t":"signal","data":{…,"sid":"…"}}`: a transfer's signal, as nearby mode's server would carry it.
- `{"t":"bye"}`: this side is leaving.

A transfer between the two is nearby mode's, short code and all, set up over the control channel. A side whose hello says `"channels":true` takes transfers on channels of this same connection: the sender picks a channel id (even from 64 on the inviting side, odd from 65 on the other), makes a negotiated data channel `nearby` with it and sends `{"sid":"…","open":<id>}`; the receiver makes the same channel and answers `{"sid":"…","ready":true}` once it's open; the sender then begins with its Commit. To a side that doesn't say so, a transfer is a connection of its own, as in nearby mode, its descriptions and candidates going as signals over the control channel.

## Between two apps

Two apps send to each other over QUIC rather than WebRTC, with [iroh](https://iroh.computer): on one network they find each other without the server, and on different networks they meet through the site's relay for apps, then connect directly where their networks allow it (hole punching), or stay on the relay where they don't. Both say `quic` in `caps` (below). Browsers can do none of this, and are none the wiser: with a browser at either end, everything is as above.

**Keys.** Each app in nearby mode has an iroh endpoint with an Ed25519 key of its own, new at every start. Its public key, as 64 lower-case hex digits, is where other apps reach it. It goes in every nearby hello as `"p2p"`, and the server passes it on in `peers` (left out when the hello had none, or not 64 hex digits). That's also how an app knows which device is at the other end of a QUIC connection: the one the server gives that key for.

**Finding each other on a network.** Each app announces itself with DNS-SD over mDNS (RFC 6762, 6763): service type `_yourfile._udp`, the instance named by its tag (the random one in its nearby hello), on its endpoint's IPv4 port, with TXT keys `v`, `caps` (the names joined with commas), `tag`, `id` (its key), `name`, `device` and `platform` as in the hello, and `port6`, its IPv6 port, when it has one. Another app that finds one shows it among the devices nearby, as on this network. One the server lists as well (the same tag) is shown once, as the server lists it.

**Finding one by its address.** On a network that doesn't pass mDNS on (guest and office Wi-Fi often don't), an app finds another at an address someone typed. Each app in nearby mode, unless it uses only relays, listens on UDP port 53318 on IPv4, or the next free one up to 53321. A question is a JSON object with `"t":"yourfile-who"`, an answer one with `"t":"yourfile-here"`; each also has the app's own `v`, `caps` (a list), `tag`, `id`, `name`, `device`, `platform`, `port` (its endpoint's IPv4 port) and `port6` when it has one, as in its announcement, and is at most 2048 bytes. An app answers only questions from local addresses (private, loopback, link-local, 100.64.0.0/10, or on one of its own networks), at most 40 in 10 seconds, and asks only such addresses. It shows the app that asked among the devices nearby, as it does one that answers, at the address the message came from and the port it gives. It asks on the port typed, or on all four, three times in 2.5 seconds; then every 25 seconds while it's in nearby mode, so the two keep each other in sight. One not heard from in 80 seconds is no longer shown.

**The relay for apps.** When the site has one (an iroh relay), `GET /api/config` also returns `"p2pRelays":[{"url":"https://…","quicPort":7842,"cert":"…"}]`. `quicPort` is where the relay tells an app its public address (QUIC address discovery); `cert` is the relay's certificate (DER, base64), which an app trusts for that relay alone, checking anything else against the web's usual roots. The relay lets in only keys the server knows, from devices in nearby mode now or in the last 10 minutes. It asks the server with `POST /api/p2p/relay-auth`, the key in `X-Iroh-Endpoint-Id` and the relay's own token in `Authorization: Bearer …`, and the server answers `true` or `false`.

**Which way.** An app sends to another over QUIC when it found it on the network, or, when the site has a relay for apps, when the server gives the other's key. It dials the key: iroh tries the addresses from the announcement, if any, and the relay, and moves to a direct path as soon as one works. An app told to use only relays, so that the other device never learns its address, has no direct path and makes no announcement: it reaches other apps through the relay for apps alone.

**The connection.** QUIC (RFC 9000), TLS 1.3 with each side's key as a raw public key (RFC 7250), ALPN `yourfile/1`. So each side knows which key is at the other end: the sender dialed the receiver's, and the receiver looks the sender's up among the devices it knows. The sender opens one bidirectional stream; one connection per transfer. Frames go on the stream as `[u32 length][frame]`, big-endian, each at most 1 MiB.

**A transfer.** As in nearby mode: Commit and Reveal both ways and the short code, made from the two keys (as hex) in place of the certificates' fingerprints, with the sender in the offerer's place; a paired sender's Proof, made the same way; then the Offer, Accept and the rest. Nothing is sealed on top of QUIC's own encryption, and the stream is in order, so the receiver's Accept doesn't set `0x01`: Chunk frames, and no lanes. After Done, the receiver finishes its side of the stream and the sender closes the connection.

A sender that hasn't reached the other app over QUIC in 5 seconds (12 when they aren't on one network) sends through the server, over WebRTC, if the server lists it.

## Not covered yet

Carrying on a transfer after the app or the page was closed in the middle of it: no client does that yet, and this document will describe it when one does. (A connection that drops while both stay open comes back by itself, and the transfer goes on from where it was.) The relay of one's own isn't between devices: its setup links are in `docs/ARCHITECTURE.md`, and the app reads the same ones.

The app's core speaks link mode, nearby mode (pairing and rooms included) and offline mode, both ends, lanes included, but not transfers on an offline connection's own channels (its hello doesn't say `channels`).

## Versions

This is version 1. Every client says what it speaks, so that each side can tell before a transfer starts:

- `v`: the version of this document, a whole number. A client that says none speaks 1 (every one before 0.8.0 said none).
- `caps`: what it can do beyond that version's plain form, as a list of names (lower-case letters, digits and `-`, at most 24 characters each and 16 of them). A client ignores the names it doesn't know. Defined so far: `quic`, an app that sends to other apps over QUIC and finds them on its network by itself (Between two apps, above); `retry`, a client that answers a `retry` offer whichever side makes it, also the one that answered the first offer (the web app, and the app from 0.11.0: before that it answered such an offer as the connecting side of DTLS, which it isn't, and a browser refuses that answer); and `pair2`, a client that pairs end to end and takes a paired sender's Proof (Pairing and From a paired device, above; the web app and the app from 0.15.0).

In nearby mode both are in the hello, and the server passes them on in `peers`. In link mode, and again in nearby mode, both are beside every session description (`{"sdp":…,"v":1,"caps":[…]}`), so they also hold for a connection made without the server's list.

A change that an older client can't ignore needs a new version. Additions an older client ignores (a new flag in Accept, a longer Ack, a capability) don't: they're only used with a client that says it has them.
