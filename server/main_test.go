package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestAppHandlerCaching(t *testing.T) {
	static := fstest.MapFS{
		"index.html":           {Data: []byte("<!doctype html><title>app</title>")},
		"sw.js":                {Data: []byte("// worker")},
		"version.json":         {Data: []byte(`{"version":"1.2.3","build":"abc"}`)},
		"manifest.webmanifest": {Data: []byte("{}")},
		"assets/index-x1.js":   {Data: []byte("console.log(1)")},
	}
	h := appHandler(static, nil)

	cases := []struct {
		path, cache, body string
	}{
		{"/assets/index-x1.js", "public, max-age=31536000, immutable", "console.log(1)"},
		// Browsers and Cloudflare must always ask for these, or installed
		// apps never hear about a new version.
		{"/sw.js", "no-cache", "// worker"},
		{"/version.json", "no-cache", `"build":"abc"`},
		{"/manifest.webmanifest", "no-cache", "{}"},
		// A share link loads the app.
		{"/k9x4", "no-cache", "<title>app</title>"},
		{"/", "no-cache", "<title>app</title>"},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, c.path, nil))
		if rec.Code != http.StatusOK {
			t.Errorf("%s: status %d", c.path, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != c.cache {
			t.Errorf("%s: Cache-Control %q, want %q", c.path, got, c.cache)
		}
		if !strings.Contains(rec.Body.String(), c.body) {
			t.Errorf("%s: body %q doesn't contain %q", c.path, rec.Body.String(), c.body)
		}
	}
}

func TestSecurityHeaders(t *testing.T) {
	h := securityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	policy := rec.Header().Get("Permissions-Policy")
	// Connect offline scans a QR code with the camera; nothing else is allowed.
	for _, want := range []string{"camera=(self)", "microphone=()", "geolocation=()"} {
		if !strings.Contains(policy, want) {
			t.Errorf("Permissions-Policy %q lacks %q", policy, want)
		}
	}
	// Received videos and sounds play from blob: URLs, in the preview.
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'self'") || !strings.Contains(csp, "media-src blob:") {
		t.Errorf("Content-Security-Policy %q", csp)
	}
}

func TestAssetLinks(t *testing.T) {
	print := strings.Repeat("ab:", 31) + "cd"
	get := func(h http.Handler) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", "/.well-known/assetlinks.json", nil))
		return rec
	}
	// No certificate named: the site vouches for no app.
	if rec := get(assetLinks("app.yourfile.here", "")); rec.Code != http.StatusNotFound {
		t.Fatalf("with no fingerprint: %d", rec.Code)
	}
	if rec := get(assetLinks("app.yourfile.here", "not a fingerprint, AB:CD")); rec.Code != http.StatusNotFound {
		t.Fatalf("with a bad fingerprint: %d", rec.Code)
	}
	rec := get(assetLinks("app.yourfile.here", print+", nonsense "+strings.ToUpper(print)))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status %d, type %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	var links []struct {
		Relation []string `json:"relation"`
		Target   struct {
			Namespace string   `json:"namespace"`
			Package   string   `json:"package_name"`
			Prints    []string `json:"sha256_cert_fingerprints"`
		} `json:"target"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &links); err != nil || len(links) != 1 {
		t.Fatalf("body %s: %v", rec.Body.String(), err)
	}
	l := links[0]
	if l.Relation[0] != "delegate_permission/common.handle_all_urls" || l.Target.Namespace != "android_app" ||
		l.Target.Package != "app.yourfile.here" || len(l.Target.Prints) != 2 || l.Target.Prints[0] != strings.ToUpper(print) {
		t.Fatalf("unexpected %+v", l)
	}
}
