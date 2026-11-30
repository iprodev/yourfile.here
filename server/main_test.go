package main

import (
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
