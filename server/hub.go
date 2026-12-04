package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// codeAlphabet leaves out characters that are easy to confuse when a link is
// read aloud or typed from a screen (0/o, 1/l/i).
const codeAlphabet = "23456789abcdefghjkmnpqrstuvwxyz"

const (
	maxMessageBytes = 64 << 10
	outboxSize      = 64
	writeTimeout    = 10 * time.Second
	pingInterval    = 25 * time.Second
	closeWait       = 5 * time.Second
	awaitPoll       = 500 * time.Millisecond
	tokenNonceBytes = 8
	tokenMACBytes   = 16
)

var (
	errTooManyRooms = errors.New("server is at capacity, try again shortly")
	errNetLimit     = errors.New("too many open links from this network")
	errNoCode       = errors.New("could not allocate a link code")
	errNotYours     = errors.New("this link can't be taken back")
)

// HubConfig holds the limits for the signaling hub.
type HubConfig struct {
	CodeLength      int
	MaxPeersPerRoom int
	MaxRooms        int
	// Per network: an IPv4 address or an IPv6 /64 (see networkKey).
	MaxRoomsPerNet int
	TombstoneTTL   time.Duration
	MaxTombstones  int
	// A sender whose connection drops without saying goodbye (a network
	// change, a phone that slept, a server restart) can take its link back
	// within this long.
	Grace time.Duration
	// Wrong link codes a network may try within FailureWindow, so live links
	// can't be found by trying codes.
	MaxFailures   int
	FailureWindow time.Duration
	// Signs the token that lets a sender take its link back, also after a
	// restart. If empty, a random one: then a link survives a dropped
	// connection but not a restart.
	LinkSecret     []byte
	ClientIPHeader string
	OriginPatterns []string
	// Open connections, shared with the nearby lobby.
	Limits *connLimits
}

// Hub matches senders and receivers by short code and relays WebRTC
// signaling between them. It never sees file contents or the encryption key:
// the key lives in the URL fragment, which browsers do not send to servers.
type Hub struct {
	cfg         HubConfig
	log         *slog.Logger
	mu          sync.Mutex
	rooms       map[string]*room
	tombstones  map[string]time.Time
	roomsPerNet map[string]int
	failures    *failures
	// Right after a (re)start, links whose senders haven't reconnected yet
	// aren't known here: a recipient opening one is asked to wait.
	started time.Time
}

type room struct {
	code string
	// What its sender takes it back with (see newToken).
	token string
	net   string
	// nil while the sender is away (its connection dropped and it may come back).
	sender *client
	away   *time.Timer
	peers  map[string]*client
	nextID int
}

// envelope is the only message shape on the signaling socket.
type envelope struct {
	Type   string          `json:"type"`
	Code   string          `json:"code,omitempty"`
	Peer   string          `json:"peer,omitempty"`
	To     string          `json:"to,omitempty"`
	From   string          `json:"from,omitempty"`
	Reason string          `json:"reason,omitempty"`
	Data   json.RawMessage `json:"data,omitempty"`
	// With "joined": what the receiver takes its place back with, after its
	// connection drops in the middle of a transfer.
	Token string `json:"token,omitempty"`
}

// rejoin is a receiver taking its place in a link back: the id it had and
// the token it was given with it.
type rejoin struct {
	peer, token string
}

// roomMessage tells a sender its link: the code, the token to take it back
// with, and who is already waiting (after taking it back).
type roomMessage struct {
	Type  string   `json:"type"`
	Code  string   `json:"code"`
	Token string   `json:"token"`
	Peers []string `json:"peers"`
}

// NewHub returns a hub with defaults filled in for any zero limits.
func NewHub(cfg HubConfig, log *slog.Logger) *Hub {
	if cfg.CodeLength < 3 {
		cfg.CodeLength = 5
	}
	if cfg.MaxPeersPerRoom <= 0 {
		cfg.MaxPeersPerRoom = 16
	}
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = 2000
	}
	if cfg.MaxRoomsPerNet <= 0 {
		cfg.MaxRoomsPerNet = 20
	}
	if cfg.TombstoneTTL <= 0 {
		cfg.TombstoneTTL = 24 * time.Hour
	}
	if cfg.MaxTombstones <= 0 {
		cfg.MaxTombstones = 200000
	}
	if cfg.Grace == 0 {
		cfg.Grace = 2 * time.Minute
	}
	if cfg.MaxFailures <= 0 {
		cfg.MaxFailures = 30
	}
	if cfg.FailureWindow <= 0 {
		cfg.FailureWindow = 10 * time.Minute
	}
	if len(cfg.LinkSecret) == 0 {
		cfg.LinkSecret = make([]byte, 32)
		_, _ = rand.Read(cfg.LinkSecret)
	}
	if cfg.Limits == nil {
		cfg.Limits = newConnLimits(defaultMaxConnections, defaultMaxConnectionsPerNet)
	}
	if log == nil {
		log = slog.Default()
	}
	return &Hub{
		cfg:         cfg,
		log:         log,
		rooms:       make(map[string]*room),
		tombstones:  make(map[string]time.Time),
		roomsPerNet: make(map[string]int),
		failures:    newFailures(cfg.MaxFailures, cfg.FailureWindow),
		started:     time.Now(),
	}
}

// Run sweeps expired tombstones and failure counts until ctx is done.
func (h *Hub) Run(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			h.mu.Lock()
			for code, exp := range h.tombstones {
				if now.After(exp) {
					delete(h.tombstones, code)
				}
			}
			h.failures.sweep(now)
			h.mu.Unlock()
		}
	}
}

// Stats reports the number of live rooms and connected receivers.
func (h *Hub) Stats() (rooms, peers int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, r := range h.rooms {
		peers += len(r.peers)
	}
	return len(h.rooms), peers
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	role := q.Get("role")
	code := strings.ToLower(q.Get("code"))
	network := networkKey(h.clientIP(r))

	if !h.cfg.Limits.acquire(network) {
		http.Error(w, "too many connections", http.StatusTooManyRequests)
		return
	}
	defer h.cfg.Limits.release(network)

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: h.cfg.OriginPatterns})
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

	switch role {
	case "sender":
		h.runSender(ctx, c, network, code, q.Get("token"))
	case "receiver":
		h.runReceiver(ctx, c, network, code, rejoin{peer: q.Get("peer"), token: q.Get("ptoken")})
	default:
		c.send(envelope{Type: "error", Reason: "unknown role"})
	}

	c.closeWith(websocket.StatusNormalClosure, "")
	select {
	case <-writerDone:
	case <-time.After(closeWait):
	}
}

func (h *Hub) runSender(ctx context.Context, c *client, network, code, token string) {
	var (
		rm    *room
		peers []string
		err   error
	)
	if code != "" || token != "" {
		rm, peers, err = h.reclaimRoom(c, network, code, token)
		if errors.Is(err, errNotYours) {
			c.send(envelope{Type: "gone"})
			return
		}
	} else {
		rm, err = h.createRoom(c, network)
	}
	if err != nil {
		c.send(envelope{Type: "error", Reason: err.Error()})
		return
	}
	h.log.Debug("room opened", "code", rm.code)
	c.sendJSON(roomMessage{Type: "room", Code: rm.code, Token: rm.token, Peers: peers})

	limits := newMessageLimits()
	for {
		msg, err := c.read(ctx)
		if err != nil {
			// A goodbye (Stop sharing, a closed tab) ends the link now. A
			// connection that just died leaves it waiting for a while.
			h.senderGone(rm, c, websocket.CloseStatus(err) != -1)
			return
		}
		if msg == nil {
			continue
		}
		now := time.Now()
		switch msg.Type {
		case "ping":
			if !limits.allowControl(now) {
				c.kill(websocket.StatusPolicyViolation, "too many messages")
				h.senderGone(rm, c, true)
				return
			}
			c.send(envelope{Type: "pong"})
		case "stop":
			h.senderGone(rm, c, true)
			return
		case "signal":
			if msg.To == "" || len(msg.Data) == 0 {
				continue
			}
			if !limits.allowSignal(len(msg.Data), now) {
				c.kill(websocket.StatusPolicyViolation, "too many messages")
				h.senderGone(rm, c, true)
				return
			}
			h.mu.Lock()
			p := rm.peers[msg.To]
			h.mu.Unlock()
			if p != nil {
				p.relay(envelope{Type: "signal", Data: msg.Data})
			}
		}
	}
}

func (h *Hub) runReceiver(ctx context.Context, c *client, network, code string, back rejoin) {
	limits := newMessageLimits()
	msgs := c.messages(ctx)

	rm, id, away, reason := h.joinRoom(c, network, code, back)
	if reason == "wait" {
		c.send(envelope{Type: "wait"})
		rm, id, away, reason = h.awaitRoom(c, msgs, limits, network, code, back)
	}
	if rm == nil {
		if reason != "" {
			c.send(envelope{Type: reason})
		}
		return
	}
	defer h.leaveRoom(rm, id, c)
	c.send(envelope{Type: "joined", Peer: id, Token: h.peerToken(code, id)})
	if away {
		c.send(envelope{Type: "sender-away"})
	}

	for msg := range msgs {
		now := time.Now()
		switch msg.Type {
		case "ping":
			if !limits.allowControl(now) {
				c.kill(websocket.StatusPolicyViolation, "too many messages")
				return
			}
			c.send(envelope{Type: "pong"})
		case "signal":
			if len(msg.Data) == 0 {
				continue
			}
			if !limits.allowSignal(len(msg.Data), now) {
				c.kill(websocket.StatusPolicyViolation, "too many messages")
				return
			}
			h.mu.Lock()
			sender := rm.sender
			h.mu.Unlock()
			if sender != nil {
				sender.relay(envelope{Type: "signal", From: id, Data: msg.Data})
			}
		}
	}
}

// awaitRoom holds a receiver whose link this server doesn't know yet because
// it has only just started: the link's sender may be on its way back. Leaving
// before then counts as a wrong code, so holding can't be used for guessing.
func (h *Hub) awaitRoom(c *client, msgs <-chan *envelope, limits *messageLimits, network, code string, back rejoin) (*room, string, bool, string) {
	poll := time.NewTicker(awaitPoll)
	defer poll.Stop()
	for {
		select {
		case msg, ok := <-msgs:
			if !ok {
				h.addFailure(network)
				return nil, "", false, ""
			}
			if msg.Type == "ping" {
				if !limits.allowControl(time.Now()) {
					c.kill(websocket.StatusPolicyViolation, "too many messages")
					h.addFailure(network)
					return nil, "", false, ""
				}
				c.send(envelope{Type: "pong"})
			}
		case <-poll.C:
			if rm, id, away, reason := h.joinRoom(c, network, code, back); reason != "wait" {
				return rm, id, away, reason
			}
		}
	}
}

func (h *Hub) addFailure(network string) {
	h.mu.Lock()
	h.failures.add(network, time.Now())
	h.mu.Unlock()
}

func (h *Hub) createRoom(c *client, network string) (*room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if len(h.rooms) >= h.cfg.MaxRooms {
		return nil, errTooManyRooms
	}
	if h.roomsPerNet[network] >= h.cfg.MaxRoomsPerNet {
		return nil, errNetLimit
	}
	for attempt := 0; attempt < 32; attempt++ {
		code, err := randomCode(h.cfg.CodeLength)
		if err != nil {
			return nil, err
		}
		if _, live := h.rooms[code]; live {
			continue
		}
		if _, dead := h.tombstones[code]; dead {
			continue
		}
		rm := &room{code: code, token: h.newToken(code), net: network, sender: c, peers: make(map[string]*client)}
		h.rooms[code] = rm
		h.roomsPerNet[network]++
		return rm, nil
	}
	return nil, errNoCode
}

// reclaimRoom gives a link back to its sender after its connection dropped.
// The token proves the code was this sender's, so after a restart, when the
// server knows nothing of the link, it starts again under the same code.
// Returns the receivers already waiting.
func (h *Hub) reclaimRoom(c *client, network, code, token string) (*room, []string, error) {
	if !validCode(code) || !h.validToken(code, token) {
		return nil, nil, errNotYours
	}
	h.mu.Lock()
	rm := h.rooms[code]
	if rm != nil && !hmac.Equal([]byte(rm.token), []byte(token)) {
		// The code is someone else's link now: a restarted server that had
		// forgotten this one gave it out again.
		h.mu.Unlock()
		return nil, nil, errNotYours
	}
	if rm == nil {
		if _, dead := h.tombstones[code]; dead {
			h.mu.Unlock()
			return nil, nil, errNotYours
		}
		if len(h.rooms) >= h.cfg.MaxRooms {
			h.mu.Unlock()
			return nil, nil, errTooManyRooms
		}
		if h.roomsPerNet[network] >= h.cfg.MaxRoomsPerNet {
			h.mu.Unlock()
			return nil, nil, errNetLimit
		}
		rm = &room{code: code, token: token, net: network, peers: make(map[string]*client)}
		h.rooms[code] = rm
		h.roomsPerNet[network]++
	}
	if rm.away != nil {
		rm.away.Stop()
		rm.away = nil
	}
	if rm.net != network {
		h.uncountLocked(rm.net)
		h.roomsPerNet[network]++
		rm.net = network
	}
	old, wasAway := rm.sender, rm.sender == nil
	rm.sender = c
	peers := make([]string, 0, len(rm.peers))
	var waiting []*client
	for id, p := range rm.peers {
		peers = append(peers, id)
		waiting = append(waiting, p)
	}
	h.mu.Unlock()

	// An older connection of the same sender that never noticed it died.
	if old != nil {
		old.closeWith(websocket.StatusNormalClosure, "replaced")
	}
	if wasAway {
		for _, p := range waiting {
			p.send(envelope{Type: "sender-back"})
		}
	}
	return rm, peers, nil
}

// senderGone handles a sender's connection ending: for good, or for now.
func (h *Hub) senderGone(rm *room, c *client, forGood bool) {
	h.mu.Lock()
	if h.rooms[rm.code] != rm || rm.sender != c {
		// Already closed, or taken back by a newer connection.
		h.mu.Unlock()
		return
	}
	if forGood || h.cfg.Grace < 0 {
		h.mu.Unlock()
		h.closeRoom(rm)
		return
	}
	rm.sender = nil
	rm.away = time.AfterFunc(h.cfg.Grace, func() { h.expire(rm) })
	peers := make([]*client, 0, len(rm.peers))
	for _, p := range rm.peers {
		peers = append(peers, p)
	}
	h.mu.Unlock()
	h.log.Debug("sender away", "code", rm.code)
	for _, p := range peers {
		p.send(envelope{Type: "sender-away"})
	}
}

// EndLink is a sender's goodbye from a page that's going away (pagehide, sent
// with navigator.sendBeacon): POST code and token, as a form. A WebSocket's
// close frame says the same, but it doesn't always reach the server (behind
// Cloudflare it didn't), and without one a link waits for its sender to come
// back. Only the link's sender has its token; a wrong one counts against the
// network like a wrong code.
func (h *Hub) EndLink(w http.ResponseWriter, r *http.Request) {
	network := networkKey(h.clientIP(r))
	h.mu.Lock()
	limited := h.failures.blocked(network, time.Now())
	h.mu.Unlock()
	if limited {
		http.Error(w, "too many tries", http.StatusTooManyRequests)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	code := strings.ToLower(r.PostForm.Get("code"))
	token := r.PostForm.Get("token")
	if !validCode(code) || !h.validToken(code, token) {
		h.addFailure(network)
		http.Error(w, "not yours", http.StatusForbidden)
		return
	}
	h.mu.Lock()
	rm := h.rooms[code]
	switch {
	case rm == nil:
		// Not here (the server restarted, and the sender hasn't been back):
		// nobody can take it back now, so whoever waits for it hears it's gone.
		if _, dead := h.tombstones[code]; !dead && len(h.tombstones) < h.cfg.MaxTombstones {
			h.tombstones[code] = time.Now().Add(h.cfg.TombstoneTTL)
		}
		h.mu.Unlock()
	case !hmac.Equal([]byte(rm.token), []byte(token)):
		// The code is someone else's link now.
		h.mu.Unlock()
	default:
		h.mu.Unlock()
		h.log.Debug("sender said goodbye", "code", code)
		h.closeRoom(rm)
	}
	w.WriteHeader(http.StatusNoContent)
}

// expire closes a room whose sender didn't come back in time.
func (h *Hub) expire(rm *room) {
	h.mu.Lock()
	gone := h.rooms[rm.code] == rm && rm.sender == nil
	h.mu.Unlock()
	if gone {
		h.closeRoom(rm)
	}
}

// closeRoom removes the room for good: its code is tombstoned so an old link
// keeps saying "gone" instead of pointing at someone else's file.
func (h *Hub) closeRoom(rm *room) {
	h.mu.Lock()
	if h.rooms[rm.code] != rm {
		h.mu.Unlock()
		return
	}
	delete(h.rooms, rm.code)
	if rm.away != nil {
		rm.away.Stop()
		rm.away = nil
	}
	if len(h.tombstones) < h.cfg.MaxTombstones {
		h.tombstones[rm.code] = time.Now().Add(h.cfg.TombstoneTTL)
	}
	h.uncountLocked(rm.net)
	peers := rm.peers
	rm.peers = map[string]*client{}
	h.mu.Unlock()

	for _, p := range peers {
		p.send(envelope{Type: "sender-left"})
		p.closeWith(websocket.StatusNormalClosure, "sender left")
	}
	h.log.Debug("room closed", "code", rm.code)
}

func (h *Hub) uncountLocked(network string) {
	if h.roomsPerNet[network] <= 1 {
		delete(h.roomsPerNet, network)
	} else {
		h.roomsPerNet[network]--
	}
}

// joinRoom adds a receiver. A network that has tried too many wrong codes is
// told so before the code is even looked up, so it learns nothing. A receiver
// coming back with its id and token takes its old place, whoever held it: the
// sender's transfer to it goes on, so the sender isn't told anything.
func (h *Hub) joinRoom(c *client, network, code string, back rejoin) (rm *room, id string, away bool, reason string) {
	h.mu.Lock()
	now := time.Now()
	if h.failures.blocked(network, now) {
		h.mu.Unlock()
		return nil, "", false, "limited"
	}
	rm = h.rooms[code]
	if rm == nil {
		_, dead := h.tombstones[code]
		if !dead && now.Sub(h.started) < h.cfg.Grace {
			// The server just started: this link's sender may be on its way back.
			h.mu.Unlock()
			return nil, "", false, "wait"
		}
		// A link that ended is no guess: someone opening an old link isn't
		// held back for it.
		if !dead {
			h.failures.add(network, now)
		}
		h.mu.Unlock()
		return nil, "", false, "gone"
	}
	returning := back.peer != "" && h.validPeerToken(code, back.peer, back.token)
	var replaced *client
	if returning {
		replaced = rm.peers[back.peer]
		if replaced == nil && len(rm.peers) >= h.cfg.MaxPeersPerRoom {
			h.mu.Unlock()
			return nil, "", false, "full"
		}
		id = back.peer
		// A room made again after a restart hands out ids after this one.
		if n, err := strconv.Atoi(strings.TrimPrefix(id, "p")); err == nil && n > rm.nextID {
			rm.nextID = n
		}
	} else {
		if len(rm.peers) >= h.cfg.MaxPeersPerRoom {
			h.mu.Unlock()
			return nil, "", false, "full"
		}
		rm.nextID++
		id = fmt.Sprintf("p%d", rm.nextID)
	}
	rm.peers[id] = c
	sender := rm.sender
	h.mu.Unlock()

	if replaced != nil && replaced != c {
		replaced.closeWith(websocket.StatusNormalClosure, "replaced")
	}
	if sender != nil && !returning {
		sender.send(envelope{Type: "peer-joined", Peer: id})
	}
	return rm, id, sender == nil, ""
}

func (h *Hub) leaveRoom(rm *room, id string, c *client) {
	h.mu.Lock()
	// Gone already, or someone took the place back meanwhile.
	ok := rm.peers[id] == c
	if ok {
		delete(rm.peers, id)
	}
	sender := rm.sender
	h.mu.Unlock()
	if ok && sender != nil {
		sender.send(envelope{Type: "peer-left", Peer: id})
	}
}

// peerToken is what a receiver takes its place back with: an HMAC of the
// link's code and its id, so it works after a restart too.
// LiveSender says whether this is the token of a link that's open now.
func (h *Hub) LiveSender(code, token string) bool {
	if !validCode(code) || !h.validToken(code, token) {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[code]
	return rm != nil && hmac.Equal([]byte(rm.token), []byte(token))
}

// LiveRecipient says whether this is a recipient of a link that's open now.
func (h *Hub) LiveRecipient(code, id, token string) bool {
	if !validCode(code) || !h.validPeerToken(code, id, token) {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	rm := h.rooms[code]
	return rm != nil && rm.peers[id] != nil
}

func (h *Hub) peerToken(code, id string) string {
	mac := hmac.New(sha256.New, h.cfg.LinkSecret)
	mac.Write([]byte("yourfile.here/peer/" + code + "/" + id))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)[:16])
}

func (h *Hub) validPeerToken(code, id, token string) bool {
	if len(id) > 12 || !strings.HasPrefix(id, "p") {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return false
	}
	want, _ := base64.RawURLEncoding.DecodeString(h.peerToken(code, id))
	return hmac.Equal(got, want)
}

// newToken makes what a sender takes its link back with: a random nonce and
// an HMAC of the code with it. The server can check it without remembering
// anything, so it works after a restart too, and the nonce tells apart two
// links that had the same code (a restarted server that has forgotten a link
// can give its code out again).
func (h *Hub) newToken(code string) string {
	nonce := make([]byte, tokenNonceBytes)
	_, _ = rand.Read(nonce)
	return base64.RawURLEncoding.EncodeToString(append(nonce, h.linkMAC(code, nonce)...))
}

func (h *Hub) validToken(code, token string) bool {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != tokenNonceBytes+tokenMACBytes {
		return false
	}
	return hmac.Equal(raw[tokenNonceBytes:], h.linkMAC(code, raw[:tokenNonceBytes]))
}

func (h *Hub) linkMAC(code string, nonce []byte) []byte {
	mac := hmac.New(sha256.New, h.cfg.LinkSecret)
	mac.Write([]byte("yourfile.here/link/" + code + "/"))
	mac.Write(nonce)
	return mac.Sum(nil)[:tokenMACBytes]
}

func validCode(code string) bool {
	if len(code) < 3 || len(code) > 12 {
		return false
	}
	for _, r := range code {
		if !strings.ContainsRune(codeAlphabet, r) {
			return false
		}
	}
	return true
}

func (h *Hub) clientIP(r *http.Request) string {
	if h.cfg.ClientIPHeader != "" {
		if v := r.Header.Get(h.cfg.ClientIPHeader); v != "" {
			return strings.TrimSpace(strings.Split(v, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func randomCode(n int) (string, error) {
	max := big.NewInt(int64(len(codeAlphabet)))
	b := make([]byte, n)
	for i := range b {
		v, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		b[i] = codeAlphabet[v.Int64()]
	}
	return string(b), nil
}

// client wraps one WebSocket with a single writer goroutine, so sends never
// block the hub and a slow consumer cannot stall anyone else.
type client struct {
	ws     *websocket.Conn
	out    chan outbound
	closed chan struct{}
	once   sync.Once
}

type outbound struct {
	data   []byte
	close  bool
	status websocket.StatusCode
	reason string
}

func newClient(ws *websocket.Conn) *client {
	return &client{ws: ws, out: make(chan outbound, outboxSize), closed: make(chan struct{})}
}

func (c *client) read(ctx context.Context) (*envelope, error) {
	typ, data, err := c.ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageText {
		return nil, nil
	}
	var msg envelope
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, nil
	}
	return &msg, nil
}

// messages reads in the background until the connection ends, so a receiver
// can be held, and still answer pings, while it waits for its link.
func (c *client) messages(ctx context.Context) <-chan *envelope {
	out := make(chan *envelope)
	go func() {
		defer close(out)
		for {
			msg, err := c.read(ctx)
			if err != nil {
				return
			}
			if msg == nil {
				continue
			}
			select {
			case out <- msg:
			case <-ctx.Done():
				return
			}
		}
	}()
	return out
}

// send queues a message from the server itself. A connection that can't
// take even that has stopped reading, and is closed.
func (c *client) send(e envelope) {
	c.sendJSON(e)
}

func (c *client) sendJSON(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	c.sendRaw(b)
}

func (c *client) sendRaw(b []byte) bool {
	select {
	case <-c.closed:
		return false
	case c.out <- outbound{data: b}:
		return true
	default:
		c.kill(websocket.StatusPolicyViolation, "too slow")
		return false
	}
}

// relay queues a message another connection sent. When this one can't keep
// up, the message is dropped instead: otherwise anyone who can send it
// messages could get it disconnected by sending too many.
func (c *client) relay(e envelope) {
	b, err := json.Marshal(e)
	if err != nil {
		return
	}
	select {
	case <-c.closed:
	case c.out <- outbound{data: b}:
	default:
	}
}

// closeWith queues a close frame behind any messages already queued.
func (c *client) closeWith(status websocket.StatusCode, reason string) {
	select {
	case <-c.closed:
	case c.out <- outbound{close: true, status: status, reason: reason}:
	default:
		c.kill(status, reason)
	}
}

func (c *client) kill(status websocket.StatusCode, reason string) {
	c.once.Do(func() {
		close(c.closed)
		go c.ws.Close(status, reason)
	})
}

func (c *client) writeLoop(ctx context.Context) {
	ping := time.NewTicker(pingInterval)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.closed:
			return
		case m := <-c.out:
			if m.close {
				c.once.Do(func() { close(c.closed) })
				_ = c.ws.Close(m.status, m.reason)
				return
			}
			wctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.ws.Write(wctx, websocket.MessageText, m.data)
			cancel()
			if err != nil {
				c.kill(websocket.StatusGoingAway, "write failed")
				return
			}
		case <-ping.C:
			pctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.ws.Ping(pctx)
			cancel()
			if err != nil {
				c.kill(websocket.StatusGoingAway, "ping failed")
				return
			}
		}
	}
}
