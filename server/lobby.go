package main

import (
	"context"
	"crypto/rand"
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
	failures map[string]*failureWindow
}

// LobbyConfig holds the lobby limits.
type LobbyConfig struct {
	MaxDevices        int
	MaxPerNetwork     int
	MaxPairKeys       int
	PairCodeTTL       time.Duration
	MaxFailures       int
	FailureWindow     time.Duration
	HelloTimeout      time.Duration
	OriginPatterns    []string
	DisableNetworkKey bool
}

type device struct {
	id       string
	c        *client
	ip       string
	name     string
	kind     string
	platform string
	groups   map[string]bool
	room     string
	pairCode string
	lastSent string
}

type pairing struct {
	owner   *device
	expires time.Time
}

type failureWindow struct {
	count int
	until time.Time
}

// PeerView is how one device appears to another.
type PeerView struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Device   string   `json:"device"`
	Platform string   `json:"platform,omitempty"`
	Via      []string `json:"via"`
	Room     string   `json:"room,omitempty"`
}

type lobbyMessage struct {
	Type     string          `json:"type"`
	Name     string          `json:"name,omitempty"`
	Device   string          `json:"device,omitempty"`
	Platform string          `json:"platform,omitempty"`
	PairKeys []string        `json:"pairKeys,omitempty"`
	Code     string          `json:"code,omitempty"`
	To       string          `json:"to,omitempty"`
	Data     json.RawMessage `json:"data,omitempty"`
}

const (
	roomAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ"
	roomCodeLen  = 5
	pairCodeLen  = 6
	maxNameRunes = 40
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
		cfg.MaxDevices = 20000
	}
	if cfg.MaxPerNetwork <= 0 {
		cfg.MaxPerNetwork = 50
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
		failures: make(map[string]*failureWindow),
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
			for ip, f := range l.failures {
				if now.After(f.until) {
					delete(l.failures, ip)
				}
			}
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
	ip := l.ipFor(r)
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

	l.serve(ctx, c, ip)

	c.closeWith(websocket.StatusNormalClosure, "")
	select {
	case <-writerDone:
	case <-time.After(closeWait):
	}
}

func (l *Lobby) serve(ctx context.Context, c *client, ip string) {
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

	d, ok := l.join(c, ip, hello)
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
		l.handle(d, &m)
	}
}

func (l *Lobby) join(c *client, ip string, hello *lobbyMessage) (*device, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.devices) >= l.cfg.MaxDevices {
		return nil, false
	}
	id, _ := randomString("abcdefghijkmnopqrstuvwxyz23456789", 12)
	d := &device{
		id:       id,
		c:        c,
		ip:       ip,
		name:     cleanName(hello.Name),
		kind:     cleanKind(hello.Device),
		platform: cleanPlatform(hello.Platform),
		groups:   make(map[string]bool),
	}
	l.devices[id] = d
	c.send(envelope{Type: "welcome", Peer: id})

	if !l.cfg.DisableNetworkKey {
		group := "net:" + networkKey(ip)
		if len(l.groups[group]) < l.cfg.MaxPerNetwork {
			l.addLocked(d, group)
		}
	}
	for _, key := range cleanPairKeys(hello.PairKeys, l.cfg.MaxPairKeys) {
		l.addLocked(d, "pair:"+key)
	}
	l.refreshLocked(l.neighboursLocked(d)...)
	l.refreshLocked(d)
	return d, true
}

func (l *Lobby) leave(d *device) {
	l.mu.Lock()
	defer l.mu.Unlock()
	affected := l.neighboursLocked(d)
	for g := range d.groups {
		l.removeLocked(d, g)
	}
	if d.pairCode != "" {
		delete(l.pairings, d.pairCode)
	}
	delete(l.devices, d.id)
	l.refreshLocked(affected...)
}

func (l *Lobby) handle(d *device, m *lobbyMessage) {
	l.mu.Lock()
	defer l.mu.Unlock()

	switch m.Type {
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
		for _, key := range cleanPairKeys(m.PairKeys, l.cfg.MaxPairKeys) {
			l.addLocked(d, "pair:"+key)
		}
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
			return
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
		if l.blockedLocked(d.ip) {
			d.c.send(envelope{Type: "pair-error", Reason: "Too many wrong codes. Wait a few minutes and try again."})
			return
		}
		code := strings.TrimSpace(strings.ReplaceAll(m.Code, " ", ""))
		p := l.pairings[code]
		if p == nil || time.Now().After(p.expires) || p.owner == d {
			l.failLocked(d.ip)
			d.c.send(envelope{Type: "pair-error", Reason: "That code is wrong or has expired."})
			return
		}
		delete(l.pairings, code)
		p.owner.pairCode = ""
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
			return
		}
		d.room = code
		l.addLocked(d, "room:"+code)
		d.c.send(envelope{Type: "room", Code: code})
		l.refreshLocked(append(before, d)...)

	case "room-join":
		if l.blockedLocked(d.ip) {
			d.c.send(envelope{Type: "room-error", Reason: "Too many wrong codes. Wait a few minutes and try again."})
			return
		}
		code := strings.ToUpper(strings.TrimSpace(m.Code))
		if len(l.groups["room:"+code]) == 0 {
			l.failLocked(d.ip)
			d.c.send(envelope{Type: "room-error", Reason: "No room with that code is open."})
			return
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

	case "signal":
		target := l.devices[m.To]
		if target == nil || target == d || len(m.Data) == 0 || !l.visibleLocked(d, target) {
			return
		}
		target.c.send(envelope{Type: "signal", From: d.id, Data: m.Data})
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
					v = &PeerView{ID: m.id, Name: m.name, Device: m.kind, Platform: m.platform}
					views[m.id] = v
				}
				if !contains(v.Via, via) {
					v.Via = append(v.Via, via)
				}
				if kind == "room" {
					v.Room = value
				}
			}
		}
		list := make([]*PeerView, 0, len(views))
		for _, v := range views {
			sort.Strings(v.Via)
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

func (l *Lobby) blockedLocked(ip string) bool {
	f := l.failures[ip]
	return f != nil && f.count >= l.cfg.MaxFailures && time.Now().Before(f.until)
}

func (l *Lobby) failLocked(ip string) {
	f := l.failures[ip]
	if f == nil || time.Now().After(f.until) {
		f = &failureWindow{until: time.Now().Add(l.cfg.FailureWindow)}
		l.failures[ip] = f
	}
	f.count++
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

func cleanName(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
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
