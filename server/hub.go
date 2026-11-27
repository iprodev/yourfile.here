package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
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
)

var (
	errTooManyRooms = errors.New("server is at capacity, try again shortly")
	errIPLimit      = errors.New("too many open links from this address")
	errNoCode       = errors.New("could not allocate a link code")
)

// HubConfig holds the limits for the signaling hub.
type HubConfig struct {
	CodeLength      int
	MaxPeersPerRoom int
	MaxRooms        int
	MaxRoomsPerIP   int
	TombstoneTTL    time.Duration
	MaxTombstones   int
	ClientIPHeader  string
	OriginPatterns  []string
}

// Hub matches senders and receivers by short code and relays WebRTC
// signaling between them. It never sees file contents or the encryption key:
// the key lives in the URL fragment, which browsers do not send to servers.
type Hub struct {
	cfg        HubConfig
	log        *slog.Logger
	mu         sync.Mutex
	rooms      map[string]*room
	tombstones map[string]time.Time
	roomsPerIP map[string]int
}

type room struct {
	code   string
	ip     string
	sender *client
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
}

// NewHub returns a hub with defaults filled in for any zero limits.
func NewHub(cfg HubConfig, log *slog.Logger) *Hub {
	if cfg.CodeLength < 3 {
		cfg.CodeLength = 4
	}
	if cfg.MaxPeersPerRoom <= 0 {
		cfg.MaxPeersPerRoom = 16
	}
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = 10000
	}
	if cfg.MaxRoomsPerIP <= 0 {
		cfg.MaxRoomsPerIP = 20
	}
	if cfg.TombstoneTTL <= 0 {
		cfg.TombstoneTTL = 24 * time.Hour
	}
	if cfg.MaxTombstones <= 0 {
		cfg.MaxTombstones = 200000
	}
	if log == nil {
		log = slog.Default()
	}
	return &Hub{
		cfg:        cfg,
		log:        log,
		rooms:      make(map[string]*room),
		tombstones: make(map[string]time.Time),
		roomsPerIP: make(map[string]int),
	}
}

// Run sweeps expired tombstones until ctx is done.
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
	ip := h.clientIP(r)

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
		h.runSender(ctx, c, ip)
	case "receiver":
		h.runReceiver(ctx, c, code)
	default:
		c.send(envelope{Type: "error", Reason: "unknown role"})
	}

	c.closeWith(websocket.StatusNormalClosure, "")
	select {
	case <-writerDone:
	case <-time.After(closeWait):
	}
}

func (h *Hub) runSender(ctx context.Context, c *client, ip string) {
	rm, err := h.createRoom(c, ip)
	if err != nil {
		c.send(envelope{Type: "error", Reason: err.Error()})
		return
	}
	defer h.closeRoom(rm)
	h.log.Debug("room opened", "code", rm.code)
	c.send(envelope{Type: "room", Code: rm.code})

	for {
		msg, err := c.read(ctx)
		if err != nil {
			return
		}
		if msg == nil || msg.Type != "signal" || msg.To == "" || len(msg.Data) == 0 {
			continue
		}
		h.mu.Lock()
		p := rm.peers[msg.To]
		h.mu.Unlock()
		if p != nil {
			p.send(envelope{Type: "signal", Data: msg.Data})
		}
	}
}

func (h *Hub) runReceiver(ctx context.Context, c *client, code string) {
	rm, id, reason := h.joinRoom(c, code)
	if rm == nil {
		c.send(envelope{Type: reason})
		return
	}
	defer h.leaveRoom(rm, id)
	c.send(envelope{Type: "joined", Peer: id})

	for {
		msg, err := c.read(ctx)
		if err != nil {
			return
		}
		if msg == nil || msg.Type != "signal" || len(msg.Data) == 0 {
			continue
		}
		rm.sender.send(envelope{Type: "signal", From: id, Data: msg.Data})
	}
}

func (h *Hub) createRoom(c *client, ip string) (*room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if len(h.rooms) >= h.cfg.MaxRooms {
		return nil, errTooManyRooms
	}
	if h.roomsPerIP[ip] >= h.cfg.MaxRoomsPerIP {
		return nil, errIPLimit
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
		rm := &room{code: code, ip: ip, sender: c, peers: make(map[string]*client)}
		h.rooms[code] = rm
		h.roomsPerIP[ip]++
		return rm, nil
	}
	return nil, errNoCode
}

// closeRoom removes the room for good: its code is tombstoned so an old link
// keeps saying "gone" instead of pointing at someone else's file.
func (h *Hub) closeRoom(rm *room) {
	h.mu.Lock()
	delete(h.rooms, rm.code)
	if len(h.tombstones) < h.cfg.MaxTombstones {
		h.tombstones[rm.code] = time.Now().Add(h.cfg.TombstoneTTL)
	}
	if h.roomsPerIP[rm.ip] <= 1 {
		delete(h.roomsPerIP, rm.ip)
	} else {
		h.roomsPerIP[rm.ip]--
	}
	peers := rm.peers
	rm.peers = map[string]*client{}
	h.mu.Unlock()

	for _, p := range peers {
		p.send(envelope{Type: "sender-left"})
		p.closeWith(websocket.StatusNormalClosure, "sender left")
	}
	h.log.Debug("room closed", "code", rm.code)
}

func (h *Hub) joinRoom(c *client, code string) (*room, string, string) {
	h.mu.Lock()
	rm := h.rooms[code]
	if rm == nil {
		h.mu.Unlock()
		return nil, "", "gone"
	}
	if len(rm.peers) >= h.cfg.MaxPeersPerRoom {
		h.mu.Unlock()
		return nil, "", "full"
	}
	rm.nextID++
	id := fmt.Sprintf("p%d", rm.nextID)
	rm.peers[id] = c
	h.mu.Unlock()

	rm.sender.send(envelope{Type: "peer-joined", Peer: id})
	return rm, id, ""
}

func (h *Hub) leaveRoom(rm *room, id string) {
	h.mu.Lock()
	_, ok := rm.peers[id]
	delete(rm.peers, id)
	h.mu.Unlock()
	if ok {
		rm.sender.send(envelope{Type: "peer-left", Peer: id})
	}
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

func (c *client) sendRaw(b []byte) {
	select {
	case <-c.closed:
	case c.out <- outbound{data: b}:
	default:
		c.kill(websocket.StatusPolicyViolation, "too slow")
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
