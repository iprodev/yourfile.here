package main

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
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

func TestHelpPages(t *testing.T) {
	static := fstest.MapFS{
		"index.html":                      {Data: []byte("<!doctype html><title>app</title>")},
		"help/en/index.html":              {Data: []byte(`<title>Help</title><link rel="canonical" href="__ORIGIN__/help/en/">`)},
		"help/en/nearby/index.html":       {Data: []byte("<title>Nearby</title>")},
		"help/fa/index.html":              {Data: []byte("<title>راهنما</title>")},
		"help/assets/help-0123456789.css": {Data: []byte("body{}")},
		"help/sitemap.xml":                {Data: []byte("<loc>__ORIGIN__/help/en/</loc>")},
		"og.json":                         {Data: []byte(`{"image":{"path":"/og.jpg"},"langs":{"en":{},"fa":{}}}`)},
	}
	previews, err := loadPreviews(static, "https://yourfile.here")
	if err != nil {
		t.Fatal(err)
	}
	h := appHandler(static, previews)
	get := func(path, language string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if language != "" {
			req.Header.Set("Accept-Language", language)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// A page: its folder's index.html, with the site's address filled in.
	rec := get("/help/en/", "")
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("/help/en/: %d, Cache-Control %q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	if body := rec.Body.String(); !strings.Contains(body, `href="https://yourfile.here/help/en/"`) || strings.Contains(body, "__ORIGIN__") {
		t.Errorf("/help/en/: %q", body)
	}
	if rec := get("/help/en/nearby/", ""); !strings.Contains(rec.Body.String(), "<title>Nearby</title>") {
		t.Errorf("/help/en/nearby/: %q", rec.Body.String())
	}
	// Without the slash, the address with it.
	if rec := get("/help/en/nearby", ""); rec.Code != http.StatusMovedPermanently || rec.Header().Get("Location") != "/help/en/nearby/" {
		t.Errorf("/help/en/nearby: %d to %q", rec.Code, rec.Header().Get("Location"))
	}
	// /help: the topics in the visitor's language, or English.
	for language, want := range map[string]string{"fa-IR,fa;q=0.9": "/help/fa/", "sv-SE": "/help/en/", "": "/help/en/"} {
		for _, path := range []string{"/help", "/help/"} {
			if rec := get(path, language); rec.Code != http.StatusFound || rec.Header().Get("Location") != want {
				t.Errorf("%s in %q: %d to %q, want %q", path, language, rec.Code, rec.Header().Get("Location"), want)
			}
		}
	}
	// Not a page: the topics.
	for _, path := range []string{"/help/en/gone/", "/help/xx/", "/help/../help/zz"} {
		if rec := get(path, ""); rec.Code != http.StatusFound || rec.Header().Get("Location") != "/help" {
			t.Errorf("%s: %d to %q", path, rec.Code, rec.Header().Get("Location"))
		}
	}
	// Its files are named by what's in them: kept for good.
	if rec := get("/help/assets/help-0123456789.css", ""); rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Errorf("help asset: %d, Cache-Control %q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	if rec := get("/help/sitemap.xml", ""); !strings.Contains(rec.Body.String(), "<loc>https://yourfile.here/help/en/</loc>") {
		t.Errorf("sitemap: %q", rec.Body.String())
	}

	// A build without help pages answers 404, rather than going round in circles.
	bare := appHandler(fstest.MapFS{"index.html": {Data: []byte("<title>app</title>")}}, nil)
	for _, path := range []string{"/help", "/help/en/"} {
		rec := httptest.NewRecorder()
		bare.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("no help pages, %s: %d", path, rec.Code)
		}
	}
}

func TestSecurityHeaders(t *testing.T) {
	h := securityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), "")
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

// The health check says how busy the server is only to the server itself:
// visitors (through nginx, with their address in X-Real-IP) get the version.
func TestHealthCountsStayOnTheServer(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := NewHub(HubConfig{ClientIPHeader: "X-Real-IP"}, log)
	lobby := NewLobby(LobbyConfig{}, hub.clientIP, log)
	ice, err := newICEConfig(defaultICEServers, nil, "", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	mux := newMux(hub, lobby, fstest.MapFS{"index.html": {Data: []byte("<!doctype html>")}}, ice, nil, nil)
	ask := func(remote, realIP string) map[string]any {
		req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		req.RemoteAddr = remote
		if realIP != "" {
			req.Header.Set("X-Real-IP", realIP)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
		var health map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatal(err)
		}
		return health
	}
	for _, c := range []struct {
		remote, realIP string
		counts         bool
	}{
		{"127.0.0.1:5000", "", true},           // the container's own health check
		{"172.18.0.1:5000", "", true},          // the installer, at the app's port
		{"172.18.0.1:5000", "127.0.0.1", true}, // nginx, asked from the server
		{"172.18.0.1:5000", "203.0.113.5", false},
		{"172.18.0.1:5000", "2001:db8::5", false},
	} {
		health := ask(c.remote, c.realIP)
		if _, has := health["links"]; has != c.counts || health["version"] != version {
			t.Errorf("from %s (%q): %v", c.remote, c.realIP, health)
		}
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
