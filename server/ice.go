package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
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
	static   []json.RawMessage
	turnURLs []string
	laneURLs []string
	// p2pRelays are the relays for two apps' own connections (an iroh relay;
	// docs/PROTOCOL.md, "Between two apps"), passed on as they are.
	p2pRelays  []p2pRelay
	turnSecret string
	turnTTL    time.Duration
	ipFor      func(*http.Request) string
	limiter    *limiter
	// live says whether a session a request names (sessionHeader) is open
	// now: TURN credentials go only to devices in a link or in nearby mode,
	// which are the only ones a relay is for. Nil: anyone gets them (tests).
	live func(kind string, fields []string) bool
	// sites caps the networks of one IPv6 /48 that get credentials.
	sites *siteNetworks
	// log says when the relay's credentials are turned down (without an
	// address: the app doesn't log them), and refused counts those answers.
	log     *slog.Logger
	refused atomic.Int64
}

// sessionHeader names the sessions a device has open (docs/PROTOCOL.md,
// "Relays"): "nearby <id> <token>", "sender <code> <token>" or "receiver
// <code> <peer> <token>", as the server gave them, separated by commas.
const sessionHeader = "X-Yourfile-Session"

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
		sites:      newSiteNetworks(defaultNetworksPerSite, turnTTL),
		log:        slog.New(slog.DiscardHandler),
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
	if len(c.turnURLs) > 0 && c.live != nil {
		withTURN = c.inSession(r)
	}
	if len(c.turnURLs) > 0 && c.ipFor != nil && withTURN {
		site, first := c.sites.allow(network, now)
		switch {
		case !site:
			withTURN = false
			if first {
				c.log.Warn("relay turned down for a block of networks (an IPv6 /48): too many of its networks asked within a credential's lifetime; TURN_NETWORKS_PER_SITE raises the limit",
					"networks", c.sites.max, "window", c.sites.ttl)
			}
		case !c.limiter.allow(network, now):
			withTURN = false
		}
		if !withTURN {
			c.refused.Add(1)
		}
	}
	servers, lanes := c.servers(now, withTURN, network)
	body := map[string]any{"iceServers": servers}
	// The site has a relay, even when this answer has no credentials for it
	// (asked before a session was open): a connection then waits for it.
	if len(c.turnURLs) > 0 {
		body["relay"] = true
	}
	if lanes != nil {
		body["laneServers"] = lanes
	}
	if len(c.p2pRelays) > 0 {
		body["p2pRelays"] = c.p2pRelays
	}
	_ = json.NewEncoder(w).Encode(body)
}

// inSession says whether the request names a session that's open now.
func (c *iceConfig) inSession(r *http.Request) bool {
	named := strings.Split(r.Header.Get(sessionHeader), ",")
	for i, session := range named {
		if i == maxNamedSessions {
			break
		}
		fields := strings.Fields(session)
		if len(fields) > 0 && c.live(fields[0], fields[1:]) {
			return true
		}
	}
	return false
}

// maxNamedSessions is as many sessions as a request's header is looked at for.
const maxNamedSessions = 4

// defaultNetworksPerSite is how many networks (IPv6 /64s) of one IPv6 /48 get
// TURN credentials within a credential's lifetime, unless
// TURN_NETWORKS_PER_SITE says otherwise (0: no limit). A household or an
// office has a few; a mobile network can give many of its customers' phones
// a /64 of the same /48; someone with a block of addresses has a /64 for every
// request, and so a place of its own in coturn's quota (user-quota, per
// network) for each. coturn's total-quota is the ceiling for everyone.
const defaultNetworksPerSite = 64

// siteNetworks remembers which networks of each IPv6 /48 got credentials, and
// when, to cap how many do.
type siteNetworks struct {
	mu    sync.Mutex
	max   int
	ttl   time.Duration
	sites map[string]map[string]time.Time
	// told: when a /48 was last turned down, to say so once per window.
	told map[string]time.Time
}

// newSiteNetworks caps each /48 at max networks (0 or less: no cap).
func newSiteNetworks(max int, ttl time.Duration) *siteNetworks {
	return &siteNetworks{max: max, ttl: ttl, sites: map[string]map[string]time.Time{}, told: map[string]time.Time{}}
}

// allow says whether a network may get credentials now, and remembers it if
// so; first, when it may not, that its /48 wasn't turned down before in this
// window. A network that isn't in an IPv6 /48 always may.
func (s *siteNetworks) allow(network string, now time.Time) (ok, first bool) {
	site := siteOf(network)
	if site == "" || s.max <= 0 {
		return true, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	nets := s.sites[site]
	for n, at := range nets {
		if now.Sub(at) > s.ttl {
			delete(nets, n)
		}
	}
	if _, known := nets[network]; !known && len(nets) >= s.max {
		if at, told := s.told[site]; told && now.Sub(at) <= s.ttl {
			return false, false
		}
		if len(s.told) >= limiterMaxKeys {
			s.sweepLocked(now)
		}
		s.told[site] = now
		return false, true
	}
	if nets == nil {
		if len(s.sites) >= limiterMaxKeys {
			s.sweepLocked(now)
		}
		nets = map[string]time.Time{}
		s.sites[site] = nets
	}
	nets[network] = now
	return true, false
}

// Refused says how many answers went without the relay's credentials, since
// the app started, because one network or one block of them asked too often.
func (c *iceConfig) Refused() int64 { return c.refused.Load() }

func (s *siteNetworks) sweepLocked(now time.Time) {
	for site, nets := range s.sites {
		for n, at := range nets {
			if now.Sub(at) > s.ttl {
				delete(nets, n)
			}
		}
		if len(nets) == 0 {
			delete(s.sites, site)
		}
	}
	for site, at := range s.told {
		if now.Sub(at) > s.ttl {
			delete(s.told, site)
		}
	}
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

// p2pRelay is a relay for apps as /api/config gives it: its address, its
// UDP port for QUIC address discovery, and its certificate (DER, base64)
// when it has one of its own, which apps then trust for it alone.
type p2pRelay struct {
	URL      string `json:"url"`
	QUICPort int    `json:"quicPort,omitempty"`
	Cert     string `json:"cert,omitempty"`
}

// newP2PRelays makes the list from the configuration: addresses (https:// or
// http://), the QUIC port (0: none) and the certificate, as a PEM file or as
// DER in base64 (neither: none, as for one with a public certificate).
func newP2PRelays(urls []string, quicPort int, certFile, certB64 string) ([]p2pRelay, error) {
	if len(urls) == 0 {
		return nil, nil
	}
	if quicPort < 0 || quicPort > 65535 {
		return nil, fmt.Errorf("P2P_RELAY_QUIC_PORT %d isn't a port", quicPort)
	}
	cert := ""
	if certB64 != "" {
		der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(certB64))
		if err == nil {
			_, err = x509.ParseCertificate(der)
		}
		if err != nil {
			return nil, fmt.Errorf("P2P_RELAY_CERT_B64 isn't a certificate: %w", err)
		}
		cert = base64.StdEncoding.EncodeToString(der)
	} else if certFile != "" {
		pemBytes, err := os.ReadFile(certFile)
		if err != nil {
			return nil, fmt.Errorf("P2P_RELAY_CERT: %w", err)
		}
		block, _ := pem.Decode(pemBytes)
		if block == nil || block.Type != "CERTIFICATE" {
			return nil, fmt.Errorf("P2P_RELAY_CERT %s holds no certificate", certFile)
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return nil, fmt.Errorf("P2P_RELAY_CERT: %w", err)
		}
		cert = base64.StdEncoding.EncodeToString(block.Bytes)
	}
	relays := make([]p2pRelay, 0, len(urls))
	for _, u := range urls {
		parsed, err := url.Parse(u)
		if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
			return nil, fmt.Errorf("P2P_RELAY_URL %q isn't an http(s) address", u)
		}
		relays = append(relays, p2pRelay{URL: u, QUICPort: quicPort, Cert: cert})
	}
	return relays, nil
}

// relayAuth answers the relay for apps when an app connects to it
// (iroh-relay's "access.http" callout): "true" for an app the lobby knows,
// that is one that's in nearby mode or was a moment ago, so the relay
// carries the site's own traffic and no one else's. The relay says who it
// is with the token they share.
func relayAuth(token string, knows func(key string, now time.Time) bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if token == "" || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
			http.Error(w, "not the relay", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Cache-Control", "no-store")
		if knows(r.Header.Get("X-Iroh-Endpoint-Id"), time.Now()) {
			_, _ = w.Write([]byte("true"))
		} else {
			_, _ = w.Write([]byte("false"))
		}
	})
}
