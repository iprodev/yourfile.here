package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Made-up keys, shaped like NotifyCenter's.
const (
	testPublicKey = "pk_ExampleExampleExample1"
	testSecretKey = "sk_ExampleExampleExampleExampleSecret"
)

func TestParseNotify(t *testing.T) {
	if c, err := parseNotify("", ""); c != nil || err != nil {
		t.Fatalf("nothing set: %v, %v", c, err)
	}
	c, err := parseNotify(" https://notify.example.com/ ", testPublicKey)
	if err != nil || c.Server != "https://notify.example.com" || c.Key != testPublicKey {
		t.Fatalf("a good one: %+v, %v", c, err)
	}
	if c, err := parseNotify("http://127.0.0.1:9090", testPublicKey); err != nil || c.Server != "http://127.0.0.1:9090" {
		t.Fatalf("plain HTTP on this machine: %+v, %v", c, err)
	}
	for _, bad := range []struct{ url, key, says string }{
		{"https://notify.example.com", "", "go together"},
		{"", testPublicKey, "go together"},
		{"http://notify.example.com", testPublicKey, "NOTIFY_URL"},
		{"https://notify.example.com/v1", testPublicKey, "NOTIFY_URL"},
		{"https://notify.example.com?x=1", testPublicKey, "NOTIFY_URL"},
		{"notify.example.com", testPublicKey, "NOTIFY_URL"},
		{"https://notify.example.com", "pk_short", "public key"},
		{"https://notify.example.com", "nope", "public key"},
	} {
		if _, err := parseNotify(bad.url, bad.key); err == nil || !strings.Contains(err.Error(), bad.says) {
			t.Errorf("%q, %q: %v, want it to say %q", bad.url, bad.key, err, bad.says)
		}
	}
	// A secret key is refused, and never repeated.
	_, err = parseNotify("https://notify.example.com", testSecretKey)
	if err == nil || !strings.Contains(err.Error(), "secret key") || strings.Contains(err.Error(), testSecretKey) {
		t.Errorf("a secret key: %v", err)
	}
}

func TestNotifyEndpoint(t *testing.T) {
	var none *notifyConfig
	rec := httptest.NewRecorder()
	none.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/notify", nil))
	if rec.Code != http.StatusNoContent || rec.Body.Len() != 0 {
		t.Errorf("without a service: %d %q", rec.Code, rec.Body.String())
	}

	c := &notifyConfig{Server: "https://notify.example.com", Key: testPublicKey}
	rec = httptest.NewRecorder()
	c.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/notify", nil))
	var got notifyConfig
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got != *c {
		t.Errorf("with one: %d %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") == "" {
		t.Error("no Cache-Control")
	}
}

func TestPolicyLetsPagesReachTheService(t *testing.T) {
	if csp := contentSecurityPolicy(""); !strings.Contains(csp, "connect-src 'self';") || !strings.Contains(csp, "img-src 'self' data: blob:;") {
		t.Errorf("without a service: %q", csp)
	}
	csp := contentSecurityPolicy("https://notify.example.com")
	if !strings.Contains(csp, "connect-src 'self' https://notify.example.com;") ||
		!strings.Contains(csp, "img-src 'self' data: blob: https://notify.example.com;") ||
		!strings.Contains(csp, "script-src 'self';") {
		t.Errorf("with one: %q", csp)
	}
}
