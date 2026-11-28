package main

import (
	"sync"
	"time"
)

// Defaults for open connections. One costs the server about 45 KB, and the
// container has 256 MB (docker-compose.yml), so 3000 leaves room to spare.
// 64 per network leaves room for an office or a mobile network where many
// people share one IPv4 address.
const (
	defaultMaxConnections       = 3000
	defaultMaxConnectionsPerNet = 64
)

// connLimits caps open WebSocket connections, overall and per network (an
// IPv4 address or an IPv6 /64, see networkKey), so that one address can't use
// up the server's memory or crowd everyone else out. Both the link hub and
// the nearby lobby take from the same pool.
type connLimits struct {
	mu        sync.Mutex
	total     int
	perNet    map[string]int
	maxTotal  int
	maxPerNet int
}

// newConnLimits caps open connections; zero or less means the default.
func newConnLimits(maxTotal, maxPerNet int) *connLimits {
	if maxTotal <= 0 {
		maxTotal = defaultMaxConnections
	}
	if maxPerNet <= 0 {
		maxPerNet = defaultMaxConnectionsPerNet
	}
	return &connLimits{perNet: make(map[string]int), maxTotal: maxTotal, maxPerNet: maxPerNet}
}

// acquire reserves a connection for a network; release must follow when it returns true.
func (l *connLimits) acquire(net string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.total >= l.maxTotal || l.perNet[net] >= l.maxPerNet {
		return false
	}
	l.total++
	l.perNet[net]++
	return true
}

func (l *connLimits) release(net string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.total--
	if l.perNet[net] <= 1 {
		delete(l.perNet, net)
	} else {
		l.perNet[net]--
	}
}

// tokenBucket is a token bucket for one connection's messages: up to burst at
// once, refilled at perSecond. Only that connection's goroutine uses it.
type tokenBucket struct {
	tokens    float64
	burst     float64
	perSecond float64
	at        time.Time
}

func newTokenBucket(perSecond, burst float64) *tokenBucket {
	return &tokenBucket{tokens: burst, burst: burst, perSecond: perSecond, at: time.Now()}
}

func (b *tokenBucket) take(cost float64, now time.Time) bool {
	b.tokens = min(b.burst, b.tokens+now.Sub(b.at).Seconds()*b.perSecond)
	b.at = now
	if b.tokens < cost {
		return false
	}
	b.tokens -= cost
	return true
}

// Per connection: what a browser needs, with room to spare. Setting up one
// transfer takes a few dozen messages (offer, answer, candidates, and again
// if the relay comes in), each a few kilobytes. A connection that goes past
// this is flooding the server or another device, and is closed.
const (
	signalsPerSecond = 40
	signalBurst      = 200
	bytesPerSecond   = 512 << 10
	bytesBurst       = 2 << 20
	// Everything else a nearby device sends (renames, pairing, rooms, pings):
	// each can make the server send every neighbour a new list.
	controlPerSecond = 2
	controlBurst     = 20
)

// messageLimits is one connection's allowance.
type messageLimits struct {
	signals *tokenBucket
	bytes   *tokenBucket
	control *tokenBucket
}

func newMessageLimits() *messageLimits {
	return &messageLimits{
		signals: newTokenBucket(signalsPerSecond, signalBurst),
		bytes:   newTokenBucket(bytesPerSecond, bytesBurst),
		control: newTokenBucket(controlPerSecond, controlBurst),
	}
}

// allowSignal charges one relayed message of size bytes.
func (m *messageLimits) allowSignal(size int, now time.Time) bool {
	return m.signals.take(1, now) && m.bytes.take(float64(size), now)
}

func (m *messageLimits) allowControl(now time.Time) bool {
	return m.control.take(1, now)
}

// failures counts wrong codes per network within a window, for codes that
// could be guessed (share links, pairing, rooms). Callers hold their own lock.
type failures struct {
	max    int
	window time.Duration
	byNet  map[string]*failureWindow
}

type failureWindow struct {
	count int
	until time.Time
}

func newFailures(max int, window time.Duration) *failures {
	return &failures{max: max, window: window, byNet: make(map[string]*failureWindow)}
}

func (f *failures) blocked(net string, now time.Time) bool {
	w := f.byNet[net]
	return w != nil && w.count >= f.max && now.Before(w.until)
}

func (f *failures) add(net string, now time.Time) {
	w := f.byNet[net]
	if w == nil || now.After(w.until) {
		w = &failureWindow{until: now.Add(f.window)}
		f.byNet[net] = w
	}
	w.count++
}

func (f *failures) sweep(now time.Time) {
	for net, w := range f.byNet {
		if now.After(w.until) {
			delete(f.byNet, net)
		}
	}
}
