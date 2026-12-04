package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/coder/websocket"
)

// Lobby powers "nearby" mode: devices that share a network, a pairing or a
// temporary room see each other and can exchange WebRTC signaling. Nothing
// is stored: pair keys live in the browsers, and every group exists only
// while someone is connected to it.
type Lobby struct {
	cfg   LobbyConfig
	log   *slog.Logger
	ipFor func(*http.Request) string

	mu       sync.Mutex
	devices  map[string]*device
	groups   map[string]map[string]*device
	pairings map[string]*pairing
	failures *failures
	// The endpoint keys of the apps in nearby mode now (how many devices say
	// each), and of those that left in the last p2pGrace.
	keys map[string]int
	left *recentKeys
}

// LobbyConfig holds the lobby limits.
type LobbyConfig struct {
	MaxDevices    int
	MaxPerNetwork int
	// A temporary room, and a pair key, show every member to every other one,
	// so their size is capped.
	MaxPerRoom        int
	MaxPerPairKey     int
	MaxPairKeys       int
	PairCodeTTL       time.Duration
	MaxFailures       int
	FailureWindow     time.Duration
	HelloTimeout      time.Duration
	OriginPatterns    []string
	DisableNetworkKey bool
	// Open connections, shared with the link hub.
	Limits *connLimits
	// Signs the token that lets a device keep its id when it reconnects. If
	// empty, a random one.
	Secret []byte
}

type device struct {
	id       string
	c        *client
	net      string
	name     string
	kind     string
	platform string
	tag      string
	version  int
	caps     []string
	// The key of the app's own endpoint (docs/PROTOCOL.md, "Between two
	// apps"), for the others to reach it through the relay for apps.
	p2p      string
	groups   map[string]bool
	room     string
	pairCode string
	// The device it's pairing with, end to end (pairCapability), and until
	// when the two may still pass pairing messages to each other.
	partner      *device
	partnerUntil time.Time
	lastSent     string
	limits       *messageLimits
}

// pairCapability is what a client says in its hello's caps when it pairs end
// to end (docs/PROTOCOL.md, "Pairing"): when both devices do, the server only
// brings them together and passes their messages on, and never learns what
// pairs them. With one that doesn't, it makes up a key for both, as before.
const pairCapability = "pair2"

// pairTalkTTL is how long two matched devices have to finish pairing.
const pairTalkTTL = 3 * time.Minute

type pairing struct {
	owner   *device
	expires time.Time
}

// PeerView is how one device appears to another.
type PeerView struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Device   string `json:"device"`
	Platform string `json:"platform,omitempty"`
	// A random tag per page load, so a device's apps can tell one device seen
	// two ways (here and over Connect offline) from two with the same name.
	Tag  string   `json:"tag,omitempty"`
	Via  []string `json:"via"`
	Room string   `json:"room,omitempty"`
	// What the device said it speaks in its hello (docs/PROTOCOL.md,
	// "Versions"): passed on as it said them, for the other device to read.
	V    int      `json:"v,omitempty"`
	Caps []string `json:"caps,omitempty"`
	// The pair keys this device and the viewer share, when it's paired with it.
	Pairs []string `json:"pairs,omitempty"`
	// An app's endpoint key, as its hello gave it.
	P2P string `json:"p2p,omitempty"`
}

type lobbyMessage struct {
	Type     string          `json:"type"`
	Name     string          `json:"name,omitempty"`
	Device   string          `json:"device,omitempty"`
	Platform string          `json:"platform,omitempty"`
	Tag      string          `json:"tag,omitempty"`
	V        int             `json:"v,omitempty"`
	Caps     []string        `json:"caps,omitempty"`
	P2P      string          `json:"p2p,omitempty"`
	PairKeys []string        `json:"pairKeys,omitempty"`
	Code     string          `json:"code,omitempty"`
	To       string          `json:"to,omitempty"`
	Data     json.RawMessage `json:"data,omitempty"`
	// In a hello: the id this page had before its connection dropped, and the
	// token it was given with it, to keep that id (so transfers in progress,
	// which other devices address by it, go on).
	ID    string `json:"id,omitempty"`
	Token string `json:"token,omitempty"`
}

const (
	deviceIDAlphabet = "abcdefghijkmnopqrstuvwxyz23456789"
	deviceIDLen      = 12
	roomAlphabet     = "ABCDEFGHJKLMNPQRSTUVWXYZ"
	roomCodeLen      = 5
	pairCodeLen      = 6
	maxNameRunes     = 40
)

var deviceKinds = map[string]bool{"desktop": true, "mobile": true, "tablet": true}

// What a device runs, shown to others as its type ("iPhone", "Windows").
// Anything else is left out.
var platforms = map[string]bool{
	"iphone": true, "ipad": true, "android": true, "mac": true, "windows": true, "linux": true, "chromeos": true,
}

// NewLobby returns a lobby with defaults filled in. ipFor extracts the client
// IP the same way the link hub does.
func NewLobby(cfg LobbyConfig, ipFor func(*http.Request) string, log *slog.Logger) *Lobby {
	if cfg.MaxDevices <= 0 {
		cfg.MaxDevices = defaultMaxConnections
	}
	if cfg.MaxPerNetwork <= 0 {
		cfg.MaxPerNetwork = 50
	}
	if cfg.MaxPerRoom <= 0 {
		cfg.MaxPerRoom = 20
	}
	if cfg.MaxPerPairKey <= 0 {
		cfg.MaxPerPairKey = 8
	}
	if cfg.Limits == nil {
		cfg.Limits = newConnLimits(defaultMaxConnections, defaultMaxConnectionsPerNet)
	}
	if cfg.MaxPairKeys <= 0 {
		cfg.MaxPairKeys = 32
	}
	if cfg.PairCodeTTL <= 0 {
		cfg.PairCodeTTL = 5 * time.Minute
	}
	if cfg.MaxFailures <= 0 {
		cfg.MaxFailures = 20
	}
	if cfg.FailureWindow <= 0 {
		cfg.FailureWindow = 10 * time.Minute
	}
	if cfg.HelloTimeout <= 0 {
		cfg.HelloTimeout = 10 * time.Second
	}
	if len(cfg.Secret) == 0 {
		cfg.Secret = make([]byte, 32)
		_, _ = rand.Read(cfg.Secret)
	}
	if log == nil {
		log = slog.Default()
	}
	return &Lobby{
		cfg:      cfg,
		log:      log,
		ipFor:    ipFor,
		devices:  make(map[string]*device),
		groups:   make(map[string]map[string]*device),
		pairings: make(map[string]*pairing),
		keys:     make(map[string]int),
		left:     newRecentKeys(maxRecentKeys),
		failures: newFailures(cfg.MaxFailures, cfg.FailureWindow),
	}
}

// Run sweeps expired pairing codes and rate-limit windows.
func (l *Lobby) Run(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			l.mu.Lock()
			for code, p := range l.pairings {
				if now.After(p.expires) {
					delete(l.pairings, code)
					if p.owner.pairCode == code {
						p.owner.pairCode = ""
					}
				}
			}
			l.failures.sweep(now)
			l.left.sweep(now.Add(-p2pGrace))
			l.mu.Unlock()
		}
	}
}

// Stats reports connected devices.
func (l *Lobby) Stats() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.devices)
}

func (l *Lobby) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	network := networkKey(l.ipFor(r))
	if !l.cfg.Limits.acquire(network) {
		http.Error(w, "too many connections", http.StatusTooManyRequests)
		return
	}
	defer l.cfg.Limits.release(network)

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: l.cfg.OriginPatterns})
	if err != nil {
		return
	}
	ws.SetReadLimit(maxMessageBytes)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	c := newClient(ws)
	writerDone := make(chan struct{})
	go func() {
		c.writeLoop(ctx)
		close(writerDone)
	}()

	l.serve(ctx, c, network)

	c.closeWith(websocket.StatusNormalClosure, "")
	select {
	case <-writerDone:
	case <-time.After(closeWait):
	}
}

func (l *Lobby) serve(ctx context.Context, c *client, network string) {
	helloCtx, cancelHello := context.WithTimeout(ctx, l.cfg.HelloTimeout)
	var hello *lobbyMessage
	for hello == nil {
		_, data, err := c.ws.Read(helloCtx)
		if err != nil {
			cancelHello()
			return
		}
		var m lobbyMessage
		if json.Unmarshal(data, &m) == nil && m.Type == "hello" {
			hello = &m
		}
	}
	cancelHello()

	d, ok := l.join(c, network, hello)
	if !ok {
		c.send(envelope{Type: "error", Reason: "server is at capacity, try again shortly"})
		return
	}
	defer l.leave(d)

	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		var m lobbyMessage
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		if !l.handle(d, &m) {
			c.kill(websocket.StatusPolicyViolation, "too many messages")
			return
		}
	}
}

func (l *Lobby) join(c *client, network string, hello *lobbyMessage) (*device, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.devices) >= l.cfg.MaxDevices {
		return nil, false
	}
	id := ""
	if hello.ID != "" && l.validToken(hello.ID, hello.Token) {
		id = hello.ID
		// Its old connection may not have noticed it's dead yet.
		if old := l.devices[id]; old != nil {
			l.leaveLocked(old)
			old.c.closeWith(websocket.StatusNormalClosure, "replaced")
		}
	} else {
		id, _ = randomString(deviceIDAlphabet, deviceIDLen)
	}
	d := &device{
		id:       id,
		c:        c,
		net:      network,
		name:     cleanName(hello.Name),
		kind:     cleanKind(hello.Device),
		platform: cleanPlatform(hello.Platform),
		tag:      cleanTag(hello.Tag),
		version:  cleanVersion(hello.V),
		caps:     cleanCaps(hello.Caps),
		p2p:      cleanKey(hello.P2P),
		groups:   make(map[string]bool),
		limits:   newMessageLimits(),
	}
	l.devices[id] = d
	if d.p2p != "" {
		l.keys[d.p2p]++
	}
	c.send(envelope{Type: "welcome", Peer: id, Token: l.token(id)})

	if !l.cfg.DisableNetworkKey {
		group := "net:" + network
		if len(l.groups[group]) < l.cfg.MaxPerNetwork {
			l.addLocked(d, group)
		}
	}
	l.addPairKeysLocked(d, hello.PairKeys)
	l.refreshLocked(l.neighboursLocked(d)...)
	l.refreshLocked(d)
	return d, true
}

func (l *Lobby) leave(d *device) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// Its id may have been taken back by a new connection meanwhile.
	if l.devices[d.id] == d {
		l.leaveLocked(d)
	}
}

func (l *Lobby) leaveLocked(d *device) {
	affected := l.neighboursLocked(d)
	for g := range d.groups {
		l.removeLocked(d, g)
	}
	if d.pairCode != "" {
		delete(l.pairings, d.pairCode)
	}
	if peer := d.partner; peer != nil && peer.partner == d && time.Now().Before(d.partnerUntil) {
		// It left while they were pairing: the other one isn't kept waiting.
		peer.c.sendJSON(map[string]any{"type": "pair-ended", "peer": d.id})
	}
	l.unpartnerLocked(d)
	delete(l.devices, d.id)
	if d.p2p != "" {
		if l.keys[d.p2p] <= 1 {
			delete(l.keys, d.p2p)
		} else {
			l.keys[d.p2p]--
		}
		l.left.add(d.p2p, time.Now())
	}
	l.refreshLocked(affected...)
}

// p2pGrace is how long the relay for apps still lets in an app after its
// connection to nearby mode closes: a transfer under way finishes, and one
// that comes back in the meantime carries on.
const p2pGrace = 10 * time.Minute

// maxRecentKeys is how many keys of apps that left the lobby remembers: far
// more than leave in p2pGrace, but few enough (about 200 bytes each) that
// connections opened and closed again and again can't fill the memory.
const maxRecentKeys = 20000

// KnowsKey says whether an app with this endpoint key is in nearby mode now,
// or was in the last p2pGrace: whom the relay for apps lets in.
func (l *Lobby) KnowsKey(key string, now time.Time) bool {
	key = cleanKey(key)
	if key == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.keys[key] > 0 || l.left.since(key, now.Add(-p2pGrace))
}

// recentKeys remembers when keys were last added, at most max of them: the
// oldest go first, whether they're too old or there are too many. Not safe
// for concurrent use (the lobby's lock covers it).
type recentKeys struct {
	at    map[string]time.Time
	order []recentKey // oldest first; a key added again also has older entries here
	max   int
}

type recentKey struct {
	key string
	at  time.Time
}

func newRecentKeys(max int) *recentKeys {
	return &recentKeys{at: make(map[string]time.Time), max: max}
}

func (r *recentKeys) add(key string, now time.Time) {
	r.at[key] = now
	r.order = append(r.order, recentKey{key, now})
	for len(r.order) > r.max {
		r.dropOldest()
	}
}

// since says whether the key was added at the given time or after it.
func (r *recentKeys) since(key string, t time.Time) bool {
	at, ok := r.at[key]
	return ok && !at.Before(t)
}

// sweep forgets the keys last added before the given time.
func (r *recentKeys) sweep(before time.Time) {
	for len(r.order) > 0 && r.order[0].at.Before(before) {
		r.dropOldest()
	}
}

func (r *recentKeys) dropOldest() {
	oldest := r.order[0]
	r.order[0] = recentKey{}
	r.order = r.order[1:]
	// Unless it was added again since.
	if r.at[oldest.key].Equal(oldest.at) {
		delete(r.at, oldest.key)
	}
}

func (r *recentKeys) len() int {
	return len(r.at)
}

// handle acts on one message. It returns false when the device sends more
// than any app would, and should be disconnected.
func (l *Lobby) handle(d *device, m *lobbyMessage) bool {
	now := time.Now()
	if m.Type == "signal" || m.Type == "pair-signal" {
		if !d.limits.allowSignal(len(m.Data), now) {
			return false
		}
	} else if !d.limits.allowControl(now) {
		return false
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	switch m.Type {
	case "ping":
		d.c.send(envelope{Type: "pong"})

	case "rename":
		d.name = cleanName(m.Name)
		l.refreshLocked(l.neighboursLocked(d)...)

	case "pair-keys":
		before := l.neighboursLocked(d)
		for g := range d.groups {
			if strings.HasPrefix(g, "pair:") {
				l.removeLocked(d, g)
			}
		}
		l.addPairKeysLocked(d, m.PairKeys)
		l.refreshLocked(append(before, l.neighboursLocked(d)...)...)
		l.refreshLocked(d)

	case "pair-start":
		if d.pairCode != "" {
			delete(l.pairings, d.pairCode)
		}
		code := ""
		for attempt := 0; attempt < 32 && code == ""; attempt++ {
			c, _ := randomString("0123456789", pairCodeLen)
			if _, taken := l.pairings[c]; !taken {
				code = c
			}
		}
		if code == "" {
			d.c.send(envelope{Type: "pair-error", Reason: "Could not create a code. Try again."})
			return true
		}
		d.pairCode = code
		l.pairings[code] = &pairing{owner: d, expires: time.Now().Add(l.cfg.PairCodeTTL)}
		d.c.sendJSON(map[string]any{"type": "pair-code", "code": code, "expiresIn": int(l.cfg.PairCodeTTL.Seconds())})

	case "pair-cancel":
		if d.pairCode != "" {
			delete(l.pairings, d.pairCode)
			d.pairCode = ""
		}

	case "pair-join":
		if l.failures.blocked(d.net, now) {
			d.c.send(envelope{Type: "pair-error", Reason: "Too many wrong codes. Wait a few minutes and try again."})
			return true
		}
		code := asciiDigits(strings.TrimSpace(strings.ReplaceAll(m.Code, " ", "")))
		p := l.pairings[code]
		if p == nil || now.After(p.expires) || p.owner == d {
			l.failures.add(d.net, now)
			d.c.send(envelope{Type: "pair-error", Reason: "That code is wrong or has expired."})
			return true
		}
		delete(l.pairings, code)
		p.owner.pairCode = ""
		if contains(d.caps, pairCapability) && contains(p.owner.caps, pairCapability) {
			// They pair between themselves: this server only passes their
			// messages on (pair-signal), for pairTalkTTL.
			l.unpartnerLocked(d)
			l.unpartnerLocked(p.owner)
			until := now.Add(pairTalkTTL)
			d.partner, d.partnerUntil = p.owner, until
			p.owner.partner, p.owner.partnerUntil = d, until
			p.owner.c.sendJSON(map[string]any{"type": "pair-match", "peer": d.id, "name": d.name, "role": "owner"})
			d.c.sendJSON(map[string]any{"type": "pair-match", "peer": p.owner.id, "name": p.owner.name, "role": "joiner"})
			return true
		}
		key, _ := randomHex(32)
		before := append(l.neighboursLocked(d), l.neighboursLocked(p.owner)...)
		l.addLocked(d, "pair:"+key)
		l.addLocked(p.owner, "pair:"+key)
		d.c.sendJSON(map[string]any{"type": "paired", "key": key, "name": p.owner.name})
		p.owner.c.sendJSON(map[string]any{"type": "paired", "key": key, "name": d.name})
		l.refreshLocked(append(before, d, p.owner)...)

	case "room-create":
		before := l.neighboursLocked(d)
		l.leaveRoomLocked(d)
		code := ""
		for attempt := 0; attempt < 32 && code == ""; attempt++ {
			c, _ := randomString(roomAlphabet, roomCodeLen)
			if len(l.groups["room:"+c]) == 0 {
				code = c
			}
		}
		if code == "" {
			d.c.send(envelope{Type: "room-error", Reason: "Could not create a room. Try again."})
			return true
		}
		d.room = code
		l.addLocked(d, "room:"+code)
		d.c.send(envelope{Type: "room", Code: code})
		l.refreshLocked(append(before, d)...)

	case "room-join":
		if l.failures.blocked(d.net, now) {
			d.c.send(envelope{Type: "room-error", Reason: "Too many wrong codes. Wait a few minutes and try again."})
			return true
		}
		code := strings.ToUpper(strings.TrimSpace(m.Code))
		members := l.groups["room:"+code]
		if len(members) == 0 {
			l.failures.add(d.net, now)
			d.c.send(envelope{Type: "room-error", Reason: "No room with that code is open."})
			return true
		}
		if _, in := members[d.id]; !in && len(members) >= l.cfg.MaxPerRoom {
			d.c.send(envelope{Type: "room-error", Reason: "That room is full."})
			return true
		}
		before := l.neighboursLocked(d)
		l.leaveRoomLocked(d)
		d.room = code
		l.addLocked(d, "room:"+code)
		d.c.send(envelope{Type: "room", Code: code})
		l.refreshLocked(append(before, append(l.neighboursLocked(d), d)...)...)

	case "room-leave":
		before := l.neighboursLocked(d)
		l.leaveRoomLocked(d)
		d.c.send(envelope{Type: "room", Code: ""})
		l.refreshLocked(append(before, d)...)

	case "pair-signal":
		peer := d.partner
		if peer == nil || peer.id != m.To || peer.partner != d || now.After(d.partnerUntil) || len(m.Data) == 0 {
			return true
		}
		peer.c.relay(envelope{Type: "pair-signal", From: d.id, Data: m.Data})

	case "pair-done":
		l.unpartnerLocked(d)

	case "signal":
		target := l.devices[m.To]
		if target == nil || target == d || len(m.Data) == 0 || !l.visibleLocked(d, target) {
			return true
		}
		target.c.relay(envelope{Type: "signal", From: d.id, Data: m.Data})
	}
	return true
}

// unpartnerLocked ends the pairing a device is in the middle of, if any, on both sides.
func (l *Lobby) unpartnerLocked(d *device) {
	if peer := d.partner; peer != nil && peer.partner == d {
		peer.partner = nil
	}
	d.partner = nil
}

// addPairKeysLocked puts a device in the groups of its pair keys, leaving out
// a key that already has as many devices as one pairing can.
func (l *Lobby) addPairKeysLocked(d *device, keys []string) {
	for _, key := range cleanPairKeys(keys, l.cfg.MaxPairKeys) {
		group := "pair:" + key
		if len(l.groups[group]) < l.cfg.MaxPerPairKey {
			l.addLocked(d, group)
		}
	}
}

func (l *Lobby) leaveRoomLocked(d *device) {
	if d.room != "" {
		l.removeLocked(d, "room:"+d.room)
		d.room = ""
	}
}

func (l *Lobby) addLocked(d *device, group string) {
	members := l.groups[group]
	if members == nil {
		members = make(map[string]*device)
		l.groups[group] = members
	}
	members[d.id] = d
	d.groups[group] = true
}

func (l *Lobby) removeLocked(d *device, group string) {
	if members := l.groups[group]; members != nil {
		delete(members, d.id)
		if len(members) == 0 {
			delete(l.groups, group)
		}
	}
	delete(d.groups, group)
}

func (l *Lobby) visibleLocked(a, b *device) bool {
	for g := range a.groups {
		if b.groups[g] {
			return true
		}
	}
	return false
}

func (l *Lobby) neighboursLocked(d *device) []*device {
	var out []*device
	for g := range d.groups {
		for _, m := range l.groups[g] {
			if m != d {
				out = append(out, m)
			}
		}
	}
	return out
}

// refreshLocked sends each device its list of visible peers, if it changed.
func (l *Lobby) refreshLocked(devs ...*device) {
	seen := make(map[string]bool, len(devs))
	for _, d := range devs {
		if d == nil || seen[d.id] || l.devices[d.id] != d {
			continue
		}
		seen[d.id] = true

		views := map[string]*PeerView{}
		for g := range d.groups {
			kind, value, _ := strings.Cut(g, ":")
			via := map[string]string{"net": "network", "pair": "paired", "room": "room"}[kind]
			for _, m := range l.groups[g] {
				if m == d {
					continue
				}
				v := views[m.id]
				if v == nil {
					v = &PeerView{ID: m.id, Name: m.name, Device: m.kind, Platform: m.platform, Tag: m.tag, V: m.version, Caps: m.caps, P2P: m.p2p}
					views[m.id] = v
				}
				if !contains(v.Via, via) {
					v.Via = append(v.Via, via)
				}
				if kind == "room" {
					v.Room = value
				}
				if kind == "pair" {
					v.Pairs = append(v.Pairs, value)
				}
			}
		}
		list := make([]*PeerView, 0, len(views))
		for _, v := range views {
			sort.Strings(v.Via)
			sort.Strings(v.Pairs)
			list = append(list, v)
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].Name != list[j].Name {
				return list[i].Name < list[j].Name
			}
			return list[i].ID < list[j].ID
		})
		payload, _ := json.Marshal(map[string]any{"type": "peers", "peers": list})
		if string(payload) == d.lastSent {
			continue
		}
		d.lastSent = string(payload)
		d.c.sendRaw(payload)
	}
}

// networkKey groups devices that are probably on the same network: the same
// public IPv4 address, the same IPv6 /64, or any private address (for
// self-hosting on a LAN).
func networkKey(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		if host, _, splitErr := net.SplitHostPort(ip); splitErr == nil {
			addr, err = netip.ParseAddr(host)
		}
		if err != nil {
			return "unknown:" + ip
		}
	}
	addr = addr.Unmap()
	if addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() {
		return "lan"
	}
	if addr.Is6() {
		prefix, _ := addr.Prefix(64)
		return prefix.String()
	}
	return addr.String()
}

// cleanName is a device's name as others see it: without control characters,
// or invisible ones that could make it look like another device's name
// (Unicode's format characters, such as a zero-width space or a direction
// override), except the zero-width non-joiner and joiner, which Persian words
// and emoji need.
func cleanName(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || (unicode.Is(unicode.Cf, r) && r != '\u200c' && r != '\u200d') {
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > maxNameRunes {
		s = string(r[:maxNameRunes])
	}
	if s == "" {
		return "Unnamed device"
	}
	return s
}

func cleanKind(s string) string {
	if deviceKinds[s] {
		return s
	}
	return "desktop"
}

func cleanPlatform(s string) string {
	if platforms[s] {
		return s
	}
	return ""
}

func cleanTag(s string) string {
	if len(s) != 16 {
		return ""
	}
	if _, err := hex.DecodeString(s); err != nil {
		return ""
	}
	return strings.ToLower(s)
}

// cleanKey is an endpoint key as the protocol writes one (64 hex digits, in
// lower case), or "" for anything else.
func cleanKey(s string) string {
	if len(s) != 64 {
		return ""
	}
	if _, err := hex.DecodeString(s); err != nil {
		return ""
	}
	return strings.ToLower(s)
}

// cleanVersion is the protocol version a hello names, or 0 (left out of what
// others see) when it names none a client could mean.
func cleanVersion(v int) int {
	if v < 1 || v > 255 {
		return 0
	}
	return v
}

// cleanCaps keeps the capabilities of a hello that could be names: short,
// lower-case, at most 16 of them. The server doesn't know what any of them
// means; the devices do.
func cleanCaps(caps []string) []string {
	var kept []string
	for _, c := range caps {
		if len(kept) == 16 {
			break
		}
		if capName(c) && !contains(kept, c) {
			kept = append(kept, c)
		}
	}
	return kept
}

func capName(s string) bool {
	if len(s) == 0 || len(s) > 24 {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z') && !(r >= '0' && r <= '9') && r != '-' {
			return false
		}
	}
	return true
}

// token is what a device keeps its id with when it reconnects: an HMAC of the id.
func (l *Lobby) token(id string) string {
	mac := hmac.New(sha256.New, l.cfg.Secret)
	mac.Write([]byte("yourfile.here/device/" + id))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)[:16])
}

// LiveDevice says whether this is a device in nearby mode now, with its token.
func (l *Lobby) LiveDevice(id, token string) bool {
	if !l.validToken(id, token) {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.devices[id] != nil
}

func (l *Lobby) validToken(id, token string) bool {
	if len(id) != deviceIDLen {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return false
	}
	want, _ := base64.RawURLEncoding.DecodeString(l.token(id))
	return hmac.Equal(got, want)
}

// asciiDigits turns Persian (۰-۹) and Arabic-Indic (٠-٩) digits into 0-9:
// what a phone's keyboard types depends on its language.
func asciiDigits(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= '۰' && r <= '۹':
			return '0' + (r - '۰')
		case r >= '٠' && r <= '٩':
			return '0' + (r - '٠')
		}
		return r
	}, s)
}

func cleanPairKeys(keys []string, max int) []string {
	var out []string
	seen := map[string]bool{}
	for _, k := range keys {
		k = strings.ToLower(k)
		if len(k) != 64 || seen[k] {
			continue
		}
		if _, err := hex.DecodeString(k); err != nil {
			continue
		}
		seen[k] = true
		out = append(out, k)
		if len(out) == max {
			break
		}
	}
	return out
}

func randomString(alphabet string, n int) (string, error) {
	max := big.NewInt(int64(len(alphabet)))
	b := make([]byte, n)
	for i := range b {
		v, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		b[i] = alphabet[v.Int64()]
	}
	return string(b), nil
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
