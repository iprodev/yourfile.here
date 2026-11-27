package main

import (
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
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
	if left := time.Until(time.Unix(expiry, 0)); left < 59*time.Minute || left > 61*time.Minute {
		t.Fatalf("credential expires in %v, want about 1h", left)
	}
	if turn.Credential != signTURNUser("north-wind", turn.Username) {
		t.Fatal("credential does not match username")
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
