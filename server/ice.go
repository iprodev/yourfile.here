package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// iceConfig is what browsers get from GET /api/config: static STUN/TURN
// entries plus, when a TURN secret is set, a TURN entry with credentials that
// expire. A leaked credential stops working on its own, and nobody can use
// the TURN server without first asking this server.
type iceConfig struct {
	static     []json.RawMessage
	turnURLs   []string
	turnSecret string
	turnTTL    time.Duration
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
		turnTTL = 12 * time.Hour
	}
	return &iceConfig{static: static, turnURLs: turnURLs, turnSecret: turnSecret, turnTTL: turnTTL}, nil
}

type turnServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
}

func (c *iceConfig) servers(now time.Time) []any {
	out := make([]any, 0, len(c.static)+1)
	for _, s := range c.static {
		out = append(out, s)
	}
	if len(c.turnURLs) > 0 {
		user := turnUsername(now.Add(c.turnTTL))
		out = append(out, turnServer{URLs: c.turnURLs, Username: user, Credential: signTURNUser(c.turnSecret, user)})
	}
	return out
}

func (c *iceConfig) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"iceServers": c.servers(time.Now())})
}

// turnUsername follows the TURN REST API convention coturn checks with
// use-auth-secret: "<expiry unix time>:<anything>".
func turnUsername(expires time.Time) string {
	var tag [6]byte
	_, _ = rand.Read(tag[:])
	return fmt.Sprintf("%d:%s", expires.Unix(), hex.EncodeToString(tag[:]))
}

// signTURNUser returns the password coturn expects for user:
// base64(HMAC-SHA1(static-auth-secret, user)).
func signTURNUser(secret, user string) string {
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(user))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}
