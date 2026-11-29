package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// Credentials per network (an IPv4 address or an IPv6 /64): a burst of
// credentialBurst, then one every credentialEvery. (How many relay sessions a
// network holds is capped separately, by coturn's user-quota: see
// turnUsername.) An app asks once per page
// and then at most every five minutes, so only scripts ever hit this. Past it
// the answer still works, just without TURN, so a busy shared address (a
// mobile network, an office) degrades to direct connections instead of
// failing.
const (
	credentialBurst = 60
	credentialEvery = time.Second
	limiterMaxKeys  = 100_000
)

// iceConfig is what browsers get from GET /api/config: static STUN/TURN
// entries plus, when a TURN secret is set, a TURN entry with credentials that
// expire. A leaked credential stops working on its own, and nobody can use
// the TURN server without first asking this server.
//
// laneURLs is the relay for a transfer's extra lanes (web/src/lib/transfer/
// lanes.ts): a second coturn with ports of its own, so lanes never take the
// places main connections need. It gets the same credentials, under
// "laneServers".
type iceConfig struct {
	static     []json.RawMessage
	turnURLs   []string
	laneURLs   []string
	turnSecret string
	turnTTL    time.Duration
	ipFor      func(*http.Request) string
	limiter    *limiter
}

func newICEConfig(staticJSON string, turnURLs []string, turnSecret string, turnTTL time.Duration) (*iceConfig, error) {
	var static []json.RawMessage
	if err := json.Unmarshal([]byte(staticJSON), &static); err != nil {
		return nil, fmt.Errorf("ICE_SERVERS must be a JSON array: %w", err)
	}
	if len(turnURLs) > 0 && turnSecret == "" {
		return nil, errors.New("TURN_URLS is set but TURN_SECRET is empty")
	}
	if turnTTL <= 0 {
		turnTTL = time.Hour
	}
	return &iceConfig{
		static:     static,
		turnURLs:   turnURLs,
		turnSecret: turnSecret,
		turnTTL:    turnTTL,
		limiter:    newLimiter(credentialBurst, credentialEvery),
	}, nil
}

type turnServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
}

func (c *iceConfig) servers(now time.Time, withTURN bool, network string) (servers []any, lanes []turnServer) {
	servers = make([]any, 0, len(c.static)+1)
	for _, s := range c.static {
		servers = append(servers, s)
	}
	if len(c.turnURLs) > 0 && withTURN {
		user := turnUsername(c.turnSecret, network, now, c.turnTTL)
		credential := signTURNUser(c.turnSecret, user)
		servers = append(servers, turnServer{URLs: c.turnURLs, Username: user, Credential: credential})
		if len(c.laneURLs) > 0 {
			lanes = []turnServer{{URLs: c.laneURLs, Username: user, Credential: credential}}
		}
	}
	return servers, lanes
}

func (c *iceConfig) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	now := time.Now()
	withTURN := true
	network := "unknown"
	if c.ipFor != nil {
		network = networkKey(c.ipFor(r))
	}
	if len(c.turnURLs) > 0 && c.ipFor != nil {
		withTURN = c.limiter.allow(network, now)
	}
	servers, lanes := c.servers(now, withTURN, network)
	body := map[string]any{"iceServers": servers}
	if lanes != nil {
		body["laneServers"] = lanes
	}
	_ = json.NewEncoder(w).Encode(body)
}

// limiter is a token bucket per key.
type limiter struct {
	mu     sync.Mutex
	burst  float64
	every  time.Duration
	tokens map[string]*bucket
}

type bucket struct {
	tokens float64
	at     time.Time
}

func newLimiter(burst int, every time.Duration) *limiter {
	return &limiter{burst: float64(burst), every: every, tokens: map[string]*bucket{}}
}

func (l *limiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.tokens[key]
	if !ok {
		if len(l.tokens) >= limiterMaxKeys {
			l.sweepLocked(now)
		}
		b = &bucket{tokens: l.burst, at: now}
		l.tokens[key] = b
	}
	b.tokens = min(l.burst, b.tokens+float64(now.Sub(b.at))/float64(l.every))
	b.at = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// sweepLocked forgets keys whose bucket has refilled: they'd start full anyway.
func (l *limiter) sweepLocked(now time.Time) {
	full := time.Duration(l.burst) * l.every
	for k, b := range l.tokens {
		if now.Sub(b.at) >= full {
			delete(l.tokens, k)
		}
	}
}

// turnUsername follows the TURN REST API convention coturn checks with
// use-auth-secret: "<expiry unix time>:<anything>".
//
// The second part names the network (an IPv4 address or IPv6 /64, hashed with
// the secret, so the relay's log doesn't show it), and the expiry is rounded
// to the TTL: every credential a network gets within one TTL window has the
// same username. coturn's user-quota counts relay sessions per username, so
// it caps how many sessions one network can hold, however many credentials
// it asks for. A credential lasts between one and two TTLs.
func turnUsername(secret, network string, now time.Time, ttl time.Duration) string {
	expires := now.Truncate(ttl).Add(2 * ttl)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("yourfile.here/turn-network/" + network))
	return fmt.Sprintf("%d:%s", expires.Unix(), hex.EncodeToString(mac.Sum(nil)[:8]))
}

// signTURNUser returns the password coturn expects for user:
// base64(HMAC-SHA1(static-auth-secret, user)).
func signTURNUser(secret, user string) string {
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(user))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}
