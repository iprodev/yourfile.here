package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSignTURNUserMatchesCoturnScheme(t *testing.T) {
	// Vector computed independently: base64(HMAC-SHA1("north-wind", user)).
	got := signTURNUser("north-wind", "1764288000:a1b2c3")
	if want := "oJym52obVor6xuFaPyCMAahoVrA="; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestConfigIssuesExpiringTURNCredentials(t *testing.T) {
	ice, err := newICEConfig(`[{"urls":"stun:stun.example.com:3478"}]`,
		[]string{"turn:turn.example.com:3478?transport=udp"}, "north-wind", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	ice.ServeHTTP(rec, httptest.NewRequest("GET", "/api/config", nil))

	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q, credentials must not be cached", cc)
	}
	var body struct {
		IceServers []struct {
			URLs       any    `json:"urls"`
			Username   string `json:"username"`
			Credential string `json:"credential"`
		} `json:"iceServers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.IceServers) != 2 {
		t.Fatalf("got %d servers, want static STUN + TURN", len(body.IceServers))
	}
	turn := body.IceServers[1]
	expiry, err := strconv.ParseInt(strings.SplitN(turn.Username, ":", 2)[0], 10, 64)
	if err != nil {
		t.Fatalf("username %q has no expiry prefix", turn.Username)
	}
	if left := time.Until(time.Unix(expiry, 0)); left < 59*time.Minute || left > 121*time.Minute {
		t.Fatalf("credential expires in %v, want between 1 and 2 hours", left)
	}
	if turn.Credential != signTURNUser("north-wind", turn.Username) {
		t.Fatal("credential does not match username")
	}
}

func TestConfigGivesLanesTheirRelayWithTheSameCredentials(t *testing.T) {
	ice, err := newICEConfig(`[]`, []string{"turn:turn.example.com:3478?transport=udp"}, "north-wind", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	get := func() (body struct {
		IceServers  []turnServer `json:"iceServers"`
		LaneServers []turnServer `json:"laneServers"`
	}) {
		rec := httptest.NewRecorder()
		ice.ServeHTTP(rec, httptest.NewRequest("GET", "/api/config", nil))
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	if body := get(); body.LaneServers != nil {
		t.Fatalf("lane servers without a lane relay: %+v", body.LaneServers)
	}
	ice.laneURLs = []string{"turn:turn.example.com:3479?transport=udp"}
	body := get()
	if len(body.LaneServers) != 1 || len(body.LaneServers[0].URLs) != 1 || body.LaneServers[0].URLs[0] != ice.laneURLs[0] {
		t.Fatalf("lane servers %+v", body.LaneServers)
	}
	if body.LaneServers[0].Username != body.IceServers[0].Username || body.LaneServers[0].Credential != body.IceServers[0].Credential {
		t.Fatal("lanes should have the main relay's credentials")
	}
}

func TestTURNUsernameIsOnePerNetworkAndWindow(t *testing.T) {
	now := time.Date(2026, 11, 28, 10, 20, 0, 0, time.UTC)
	a := turnUsername("north-wind", "198.51.100.7", now, time.Hour)
	if b := turnUsername("north-wind", "198.51.100.7", now.Add(30*time.Minute), time.Hour); b != a {
		t.Fatalf("same network, same hour: %s and %s", a, b)
	}
	if b := turnUsername("north-wind", "198.51.100.8", now, time.Hour); b == a {
		t.Fatal("two networks got the same username")
	}
	if b := turnUsername("north-wind", "198.51.100.7", now.Add(time.Hour), time.Hour); b == a {
		t.Fatal("the next window should get a new username")
	}
	if strings.Contains(a, "198.51") {
		t.Fatalf("username %s shows the address", a)
	}
	expiry, _ := strconv.ParseInt(strings.SplitN(a, ":", 2)[0], 10, 64)
	if got := time.Unix(expiry, 0).UTC(); !got.Equal(time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)) {
		t.Fatalf("expires %v", got)
	}
}

func TestConfigRejectsTURNWithoutSecret(t *testing.T) {
	if _, err := newICEConfig(`[]`, []string{"turn:turn.example.com"}, "", time.Hour); err == nil {
		t.Fatal("expected an error for TURN URLs without a secret")
	}
	if _, err := newICEConfig(`{"not":"an array"}`, nil, "", 0); err == nil {
		t.Fatal("expected an error for malformed ICE_SERVERS")
	}
}

func TestCredentialsAreRateLimitedPerNetwork(t *testing.T) {
	ice, err := newICEConfig(`[{"urls":"stun:stun.example.com:3478"}]`,
		[]string{"turn:turn.example.com:3478?transport=udp"}, "north-wind", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ice.ipFor = func(r *http.Request) string { return r.Header.Get("X-Real-IP") }
	servers := func(ip string) int {
		req := httptest.NewRequest("GET", "/api/config", nil)
		req.Header.Set("X-Real-IP", ip)
		rec := httptest.NewRecorder()
		ice.ServeHTTP(rec, req)
		var body struct {
			IceServers []json.RawMessage `json:"iceServers"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return len(body.IceServers)
	}

	for i := 0; i < credentialBurst; i++ {
		if n := servers("198.51.100.7"); n != 2 {
			t.Fatalf("request %d: got %d servers, want STUN + TURN", i+1, n)
		}
	}
	// Past the burst: still an answer, only without TURN.
	if n := servers("198.51.100.7"); n != 1 {
		t.Fatalf("over the limit: got %d servers, want STUN only", n)
	}
	// Other networks are unaffected; an IPv6 /64 counts as one network.
	if n := servers("203.0.113.9"); n != 2 {
		t.Fatalf("another address: got %d servers", n)
	}
	for i := 0; i < credentialBurst; i++ {
		servers("2001:db8:1:2::" + strconv.Itoa(i+1))
	}
	if n := servers("2001:db8:1:2::ffff"); n != 1 {
		t.Fatalf("same /64: got %d servers, want STUN only", n)
	}
}

func TestLimiterRefillsAndForgets(t *testing.T) {
	l := newLimiter(2, time.Second)
	now := time.Unix(1_000, 0)
	if !l.allow("a", now) || !l.allow("a", now) || l.allow("a", now) {
		t.Fatal("burst of 2 not enforced")
	}
	if !l.allow("a", now.Add(time.Second)) {
		t.Fatal("no token after a second")
	}
	l.sweepLocked(now.Add(time.Hour))
	if len(l.tokens) != 0 {
		t.Fatalf("idle keys kept: %d", len(l.tokens))
	}
}

func TestRelaysForAppsComeWithTheirCertificate(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{"turn.example.com"}, NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "relay.crt")
	if err := os.WriteFile(file, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	relays, err := newP2PRelays([]string{"https://turn.example.com:3340"}, 7842, file, "")
	if err != nil {
		t.Fatal(err)
	}
	ice, err := newICEConfig(`[]`, nil, "", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ice.p2pRelays = relays
	rec := httptest.NewRecorder()
	ice.ServeHTTP(rec, httptest.NewRequest("GET", "/api/config", nil))
	var body struct {
		P2PRelays []p2pRelay `json:"p2pRelays"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.P2PRelays) != 1 || body.P2PRelays[0].URL != "https://turn.example.com:3340" || body.P2PRelays[0].QUICPort != 7842 ||
		body.P2PRelays[0].Cert != base64.StdEncoding.EncodeToString(der) {
		t.Fatalf("relays for apps %+v", body.P2PRelays)
	}
	// The same certificate given as base64 instead.
	if inline, err := newP2PRelays([]string{"https://turn.example.com:3340"}, 7842, "", base64.StdEncoding.EncodeToString(der)); err != nil || inline[0].Cert != relays[0].Cert {
		t.Fatalf("inline certificate: %v %+v", err, inline)
	}
	if _, err := newP2PRelays([]string{"https://turn.example.com:3340"}, 7842, "", "bm90IGEgY2VydA=="); err == nil {
		t.Fatal("that isn't a certificate")
	}
	if none, _ := newP2PRelays(nil, 7842, file, ""); none != nil {
		t.Fatal("no address, no relay")
	}
	for _, bad := range []string{"turn:turn.example.com", "https://", "nonsense"} {
		if _, err := newP2PRelays([]string{bad}, 0, "", ""); err == nil {
			t.Fatalf("%q isn't a relay's address", bad)
		}
	}
	if _, err := newP2PRelays([]string{"https://turn.example.com"}, 0, filepath.Join(t.TempDir(), "missing"), ""); err == nil {
		t.Fatal("a missing certificate is an error")
	}
}

func TestTheRelayAsksWhoMayUseIt(t *testing.T) {
	known := strings.Repeat("ab", 32)
	h := relayAuth("shared", func(key string, now time.Time) bool { return key == known })
	ask := func(token, key string) (int, string) {
		req := httptest.NewRequest("POST", "/api/p2p/relay-auth", nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("X-Iroh-Endpoint-Id", key)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	if code, body := ask("shared", known); code != 200 || body != "true" {
		t.Fatalf("a known app: %d %q", code, body)
	}
	if code, body := ask("shared", strings.Repeat("cd", 32)); code != 200 || body != "false" {
		t.Fatalf("an unknown one: %d %q", code, body)
	}
	if code, _ := ask("guess", known); code != http.StatusUnauthorized {
		t.Fatal("only the relay may ask")
	}
	if code, _ := ask("", known); code != http.StatusUnauthorized {
		t.Fatal("only the relay may ask")
	}
	h = relayAuth("", func(string, time.Time) bool { return true })
	if code, _ := ask("", known); code != http.StatusUnauthorized {
		t.Fatal("without a token, nobody may ask")
	}
}

// TURN credentials go only to a device in a link or in nearby mode now, which
// names its session as the server gave it; the rest get STUN alone.
func TestTURNOnlyForOpenSessions(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := NewHub(HubConfig{ClientIPHeader: "X-Test-IP"}, log)
	lobby := NewLobby(LobbyConfig{}, hub.clientIP, log)
	ice, err := newICEConfig(`[{"urls":"stun:stun.example.com:3478"}]`, []string{"turn:turn.example.com:3478"}, "north-wind", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	ice.laneURLs = []string{"turn:turn.example.com:3479"}
	ice.ipFor = hub.clientIP
	ice.live = func(kind string, fields []string) bool {
		switch {
		case kind == "nearby" && len(fields) == 2:
			return lobby.LiveDevice(fields[0], fields[1])
		case kind == "sender" && len(fields) == 2:
			return hub.LiveSender(fields[0], fields[1])
		case kind == "receiver" && len(fields) == 3:
			return hub.LiveRecipient(fields[0], fields[1], fields[2])
		}
		return false
	}
	hubSrv := httptest.NewServer(hub)
	t.Cleanup(hubSrv.Close)
	lobbySrv := httptest.NewServer(lobby)
	t.Cleanup(lobbySrv.Close)

	relays := func(session string) (turn, lanes bool) {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/config", nil)
		req.Header.Set("X-Test-IP", "198.51.100.8")
		if session != "" {
			req.Header.Set(sessionHeader, session)
		}
		rec := httptest.NewRecorder()
		ice.ServeHTTP(rec, req)
		var body struct {
			IceServers  []map[string]any `json:"iceServers"`
			LaneServers []map[string]any `json:"laneServers"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		for _, s := range body.IceServers {
			if s["username"] != nil {
				turn = true
			}
		}
		return turn, len(body.LaneServers) > 0
	}
	if turn, lanes := relays(""); turn || lanes {
		t.Fatal("TURN without a session")
	}
	// Still, it says there's a relay, for a connection to wait for.
	rec := httptest.NewRecorder()
	ice.ServeHTTP(rec, httptest.NewRequest("GET", "/api/config", nil))
	if !strings.Contains(rec.Body.String(), `"relay":true`) {
		t.Fatalf("no word of the relay: %s", rec.Body.String())
	}

	// Nearby: while connected, with its token.
	device := connectDevice(t, lobbySrv, "198.51.100.8", "Desk")
	nearby := "nearby " + device.id + " " + device.welcome.Token
	if turn, lanes := relays(nearby); !turn || !lanes {
		t.Fatal("no TURN for a device in nearby mode")
	}
	if turn, _ := relays("nearby " + device.id + " not-its-token"); turn {
		t.Fatal("TURN with a wrong token")
	}

	// A link's sender and recipient.
	sender := mustDialFrom(t, hubSrv, "198.51.100.8", "role=sender")
	link := recvRoom(t, sender)
	if turn, _ := relays("sender " + link.Code + " " + link.Token); !turn {
		t.Fatal("no TURN for a link's sender")
	}
	receiver := mustDialFrom(t, hubSrv, "198.51.100.9", "role=receiver&code="+link.Code)
	joined := expect(t, recv(t, receiver), "joined")
	recipient := "receiver " + link.Code + " " + joined.Peer + " " + joined.Token
	if turn, _ := relays("nobody here, " + recipient); !turn {
		t.Fatal("no TURN for a link's recipient")
	}

	// Once they've gone, no more.
	_ = device.ws.Close(websocket.StatusNormalClosure, "")
	receiver.Close(websocket.StatusNormalClosure, "")
	waitFor(t, func() bool {
		turn, _ := relays(nearby + ", " + recipient)
		return !turn
	})
	sender.Close(websocket.StatusNormalClosure, "tab closed")
	waitFor(t, func() bool {
		turn, _ := relays("sender " + link.Code + " " + link.Token)
		return !turn
	})
}

// Someone with a block of IPv6 addresses gets credentials for so many of its
// /64s at a time, not one for each; turning the rest down is said once per
// window, without an address, and counted.
func TestTURNNetworksPerSite(t *testing.T) {
	ice, err := newICEConfig(`[]`, []string{"turn:turn.example.com:3478"}, "north-wind", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if ice.sites.max != defaultNetworksPerSite {
		t.Fatalf("the default is %d networks, not %d", ice.sites.max, defaultNetworksPerSite)
	}
	const max = 5
	ice.sites = newSiteNetworks(max, time.Hour)
	var logged bytes.Buffer
	ice.log = slog.New(slog.NewTextHandler(&logged, nil))
	ip := ""
	ice.ipFor = func(*http.Request) string { return ip }
	turn := func(addr string) bool {
		ip = addr
		rec := httptest.NewRecorder()
		ice.ServeHTTP(rec, httptest.NewRequest("GET", "/api/config", nil))
		return strings.Contains(rec.Body.String(), "username")
	}
	for i := range max {
		if !turn(fmt.Sprintf("2001:db8:7:%x::1", i)) {
			t.Fatalf("network %d of the /48 got no TURN", i+1)
		}
	}
	if turn("2001:db8:7:ff::1") || turn("2001:db8:7:fe::1") {
		t.Fatal("one network too many in the /48 got TURN")
	}
	if got := strings.Count(logged.String(), "relay turned down"); got != 1 {
		t.Fatalf("said %d times that the /48 was turned down, not once:\n%s", got, logged.String())
	}
	if strings.Contains(logged.String(), "2001:db8") {
		t.Fatalf("the log has an address in it:\n%s", logged.String())
	}
	if ice.Refused() != 2 {
		t.Fatalf("%d answers counted as turned down, not 2", ice.Refused())
	}
	if !turn("2001:db8:7:3::9") || !turn("2001:db8:8:1::1") || !turn("198.51.100.1") {
		t.Fatal("a network that had TURN, another /48 or an IPv4 address got none")
	}
	// A credential's lifetime later, the /48 has room again.
	if ok, _ := ice.sites.allow("2001:db8:7:ff::/64", time.Now().Add(2*time.Hour)); !ok {
		t.Fatal("the /48 stayed full")
	}
	// No limit at all.
	open := newSiteNetworks(0, time.Hour)
	for i := range 300 {
		if ok, _ := open.allow(fmt.Sprintf("2001:db8:9:%x::/64", i), time.Now()); !ok {
			t.Fatalf("with no limit, network %d was turned down", i+1)
		}
	}
}
