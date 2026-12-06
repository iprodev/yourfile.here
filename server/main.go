// Command server runs yourfile.here: it serves the web app and a small
// WebSocket signaling endpoint that introduces two browsers to each other.
// Files travel browser to browser over WebRTC and never touch this server.
package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

//go:embed all:public
var publicFS embed.FS

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

// defaultICEServers is Cloudflare's public STUN server (free, and the one the
// privacy page names). TURN comes from TURN_URLS.
const defaultICEServers = `[{"urls":["stun:stun.cloudflare.com:3478"]}]`

func main() {
	addr := flag.String("addr", env("ADDR", ":8080"), "listen address")
	codeLength := flag.Int("code-length", envInt("CODE_LENGTH", 5), "characters in a share code")
	origins := flag.String("origins", env("ALLOWED_ORIGINS", ""), "comma-separated extra WebSocket origin patterns (same host is always allowed)")
	ipHeader := flag.String("ip-header", env("CLIENT_IP_HEADER", ""), "trusted header carrying the client IP, e.g. CF-Connecting-IP")
	iceServers := flag.String("ice-servers", env("ICE_SERVERS", defaultICEServers), "JSON array of static RTCIceServer objects handed to browsers")
	turnURLs := flag.String("turn-urls", env("TURN_URLS", ""), "comma-separated TURN URLs that get short-lived credentials")
	laneURLs := flag.String("turn-lane-urls", env("TURN_LANE_URLS", ""), "comma-separated TURN URLs of the relay for transfers' extra lanes (same credentials as -turn-urls)")
	turnSecret := flag.String("turn-secret", env("TURN_SECRET", ""), "shared secret with coturn (static-auth-secret); prefer the env var")
	turnTTL := flag.Duration("turn-ttl", envDuration("TURN_TTL", time.Hour), "lifetime of issued TURN credentials")
	networksPerSite := flag.Int("turn-networks-per-site", envInt("TURN_NETWORKS_PER_SITE", defaultNetworksPerSite), "networks (IPv6 /64s) of one IPv6 /48 that get TURN credentials within their lifetime (0: no limit)")
	p2pURLs := flag.String("p2p-relay-urls", env("P2P_RELAY_URLS", ""), "comma-separated addresses of the relay for apps' own connections (an iroh relay), like https://turn.yourfile.here:3340")
	p2pQUICPort := flag.Int("p2p-relay-quic-port", envInt("P2P_RELAY_QUIC_PORT", 0), "its UDP port for QUIC address discovery (0: none)")
	p2pCert := flag.String("p2p-relay-cert", env("P2P_RELAY_CERT", ""), "its certificate (PEM file), when it's one of its own rather than a public one")
	p2pCertB64 := flag.String("p2p-relay-cert-b64", env("P2P_RELAY_CERT_B64", ""), "or that certificate as DER in base64")
	linkGrace := flag.Duration("link-grace", envDuration("LINK_GRACE", 2*time.Minute), "how long a link waits for its sender after the sender's connection drops (negative: not at all)")
	notifyURL := flag.String("notify-url", env("NOTIFY_URL", ""), "the address of the NotifyCenter the site's announcements and statistics come from, like https://notify.example.com (empty: none)")
	notifyKey := flag.String("notify-key", env("NOTIFY_KEY", ""), "the site's public key there (pk_…)")
	publicURL := flag.String("public-url", env("PUBLIC_URL", ""), "the site's public address, like https://yourfile.here, for link previews (empty: the address each request came to)")
	maxConns := flag.Int("max-connections", envInt("MAX_CONNECTIONS", defaultMaxConnections), "open WebSocket connections at most (about 45 KB each)")
	maxConnsPerNet := flag.Int("max-connections-per-network", envInt("MAX_CONNECTIONS_PER_NETWORK", defaultMaxConnectionsPerNet), "open WebSocket connections per IPv4 address or IPv6 /64")
	debug := flag.Bool("debug", os.Getenv("DEBUG") != "", "verbose logging")
	healthcheck := flag.Bool("healthcheck", false, "probe /healthz on the local server and exit (for container health checks)")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println("yourfile.here", version)
		return
	}

	if *healthcheck {
		os.Exit(probe(*addr))
	}

	level := slog.LevelInfo
	if *debug {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	ice, err := newICEConfig(*iceServers, splitList(*turnURLs), *turnSecret, *turnTTL)
	if err != nil {
		log.Error("bad ICE configuration", "err", err)
		os.Exit(1)
	}
	ice.laneURLs = splitList(*laneURLs)
	ice.sites = newSiteNetworks(*networksPerSite, ice.turnTTL)
	ice.log = log
	if len(ice.turnURLs) > 0 {
		log.Info("TURN enabled", "urls", ice.turnURLs, "lane_urls", ice.laneURLs, "credential_ttl", ice.turnTTL)
	}
	if ice.p2pRelays, err = newP2PRelays(splitList(*p2pURLs), *p2pQUICPort, *p2pCert, *p2pCertB64); err != nil {
		log.Error("bad relay for apps", "err", err)
		os.Exit(1)
	}
	if len(ice.p2pRelays) > 0 {
		log.Info("relay for apps", "urls", splitList(*p2pURLs), "quic_port", *p2pQUICPort)
	}

	limits := newConnLimits(*maxConns, *maxConnsPerNet)
	// Signs what senders, receivers and nearby devices get their place back
	// with after a dropped connection; derived from TURN_SECRET, so it
	// survives a restart.
	secret := linkSecret(*turnSecret)
	hub := NewHub(HubConfig{
		CodeLength:     *codeLength,
		Grace:          *linkGrace,
		LinkSecret:     secret,
		ClientIPHeader: *ipHeader,
		OriginPatterns: splitList(*origins),
		Limits:         limits,
	}, log)

	lobby := NewLobby(LobbyConfig{OriginPatterns: splitList(*origins), Limits: limits, Secret: secret}, hub.clientIP, log)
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

	static, err := fs.Sub(publicFS, "public")
	if err != nil {
		log.Error("embedded web app missing", "err", err)
		os.Exit(1)
	}
	origin, err := publicOrigin(*publicURL)
	if err != nil {
		log.Error("bad configuration", "err", err)
		os.Exit(1)
	}
	notify, err := parseNotify(*notifyURL, *notifyKey)
	if err != nil {
		log.Error("bad configuration", "err", err)
		os.Exit(1)
	}
	if notify != nil {
		log.Info("announcements and statistics", "from", notify.Server)
	}
	previews, err := loadPreviews(static, origin)
	if err != nil {
		log.Error("link previews", "err", err)
		os.Exit(1)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           newMux(hub, lobby, static, ice, previews, notify),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go hub.Run(ctx)
	go lobby.Run(ctx)

	go func() {
		log.Info("listening", "addr", *addr, "version", version)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server stopped", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func newMux(hub *Hub, lobby *Lobby, static fs.FS, ice *iceConfig, previews *previews, notify *notifyConfig) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /ws", hub)
	mux.HandleFunc("POST /api/link/end", hub.EndLink)
	mux.Handle("GET /ws/nearby", lobby)
	mux.Handle("GET /api/config", ice)
	mux.Handle("GET /api/notify", notify)
	// The relay for apps asks whether to let an app in (P2P_RELAY_AUTH_TOKEN:
	// the token it says who it is with; without one, it's never asked).
	mux.Handle("POST /api/p2p/relay-auth", relayAuth(os.Getenv("P2P_RELAY_AUTH_TOKEN"), lobby.KnowsKey))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		health := map[string]any{"version": version}
		// How busy it is, only for the server itself (the container's health
		// check, the installer, nginx asked from the server): through
		// Cloudflare, anyone could watch it.
		if fromHere(hub.clientIP(r)) {
			rooms, peers := hub.Stats()
			health["links"] = rooms
			health["recipients"] = peers
			health["nearby_devices"] = lobby.Stats()
			// Answers without the relay's credentials because one network,
			// or one IPv6 /48, asked too often (since the app started).
			health["relay_refused"] = ice.Refused()
		}
		_ = json.NewEncoder(w).Encode(health)
	})
	// The installed app's share target is handled by the service worker. If
	// it isn't running yet, don't show an error: just open the app.
	mux.HandleFunc("POST /share-target", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	// The Android app opens the site's links: the site says which app may
	// (Android's "app links"), by the certificate it's signed with.
	mux.Handle("GET /.well-known/assetlinks.json", assetLinks(env("ANDROID_APP_ID", "app.yourfile.here"), os.Getenv("ANDROID_APP_FINGERPRINTS")))
	mux.Handle("/", appHandler(static, previews))
	return securityHeaders(mux, notify.origin())
}

// fromHere says whether a client address is the server's own or on its
// private networks (Docker's, or a LAN it's run on), rather than a visitor's
// from the internet.
func fromHere(ip string) bool {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	return addr.IsLoopback() || addr.IsPrivate()
}

// assetLinks answers Android's question "may this app open this site's
// links?" for the app signed with one of the given certificates: their
// SHA-256 fingerprints as keytool prints them (AB:CD:…), separated by commas
// or spaces. With none, there's no such file (404): links open in a browser.
func assetLinks(app, fingerprints string) http.Handler {
	var prints []string
	for _, f := range strings.FieldsFunc(fingerprints, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' }) {
		f = strings.ToUpper(strings.TrimSpace(f))
		if certFingerprint.MatchString(f) {
			prints = append(prints, f)
		}
	}
	body, _ := json.Marshal([]map[string]any{{
		"relation": []string{"delegate_permission/common.handle_all_urls"},
		"target": map[string]any{
			"namespace":                "android_app",
			"package_name":             app,
			"sha256_cert_fingerprints": prints,
		},
	}})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(prints) == 0 {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		_, _ = w.Write(body)
	})
}

// A certificate's SHA-256 fingerprint: 32 bytes in hex, colons between.
var certFingerprint = regexp.MustCompile(`^[0-9A-F]{2}(:[0-9A-F]{2}){31}$`)

// appHandler serves built assets and falls back to index.html, so share
// links like /k9x4 load the app. With previews, the page carries the link
// preview's tags (preview.go). The help pages are its own (helpPage).
func appHandler(static fs.FS, previews *previews) http.Handler {
	files := http.FileServerFS(static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name == "help" || strings.HasPrefix(name, "help/") {
			helpPage(w, r, static, files, previews, name)
			return
		}
		if name != "" && name != "index.html" {
			if info, err := fs.Stat(static, name); err == nil && !info.IsDir() {
				switch {
				case strings.HasPrefix(name, "assets/"):
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				case name == "sw.js" || name == "version.json":
					// How installed apps notice a new version: never cache.
					w.Header().Set("Cache-Control", "no-cache")
				case strings.HasSuffix(name, ".webmanifest"):
					w.Header().Set("Content-Type", "application/manifest+json")
					w.Header().Set("Cache-Control", "no-cache")
				case name == "og.jpg":
					// Pages ask for it with ?v= and its hash.
					w.Header().Set("Cache-Control", "public, max-age=604800")
				}
				files.ServeHTTP(w, r)
				return
			}
		}
		index, err := fs.ReadFile(static, "index.html")
		if err != nil {
			http.Error(w, "web app not built: run `make web`", http.StatusServiceUnavailable)
			return
		}
		if previews != nil {
			index = previews.page(index, r)
			w.Header().Set("Vary", "Accept-Language")
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(index)
	})
}

// helpOrigin stands for the site's address in the help pages and their
// sitemap (web/scripts/help.mjs), which are made before it's known.
const helpOrigin = "__ORIGIN__"

// helpPage serves the help pages (web/help): a folder for each, with its
// index.html, in /help/<lang>/. /help goes to the topics in the visitor's
// language, and an address that isn't a page there goes to the topics too.
// Their stylesheet, script and screenshots, in /help/assets/, are named by
// what's in them, so they're kept for good.
func helpPage(w http.ResponseWriter, r *http.Request, static fs.FS, files http.Handler, previews *previews, name string) {
	origin := originOf(r)
	if previews != nil && previews.origin != "" {
		origin = previews.origin
	}
	made := func(dir string) bool {
		_, err := fs.Stat(static, dir+"/index.html")
		return err == nil
	}
	if name == "help" {
		lang := "en"
		if previews != nil {
			lang, _ = previews.langFor(r)
		}
		if !made("help/" + lang) {
			lang = "en"
		}
		if !made("help/" + lang) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Vary", "Accept-Language")
		w.Header().Set("Cache-Control", "no-cache")
		http.Redirect(w, r, "/help/"+lang+"/", http.StatusFound)
		return
	}
	info, err := fs.Stat(static, name)
	switch {
	case err == nil && !info.IsDir() && strings.HasPrefix(name, "help/assets/"):
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		files.ServeHTTP(w, r)
		return
	case err == nil && !info.IsDir() && name == "help/sitemap.xml":
		sitemap, err := fs.ReadFile(static, name)
		if err != nil {
			break
		}
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(bytes.ReplaceAll(sitemap, []byte(helpOrigin), []byte(origin)))
		return
	case err == nil && info.IsDir():
		page, err := fs.ReadFile(static, name+"/index.html")
		if err != nil {
			break
		}
		if !strings.HasSuffix(r.URL.Path, "/") {
			http.Redirect(w, r, "/"+name+"/", http.StatusMovedPermanently)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(bytes.ReplaceAll(page, []byte(helpOrigin), []byte(origin)))
		return
	}
	// Not a page: the topics, where there are any.
	if made("help/en") {
		http.Redirect(w, r, "/help", http.StatusFound)
		return
	}
	http.NotFound(w, r)
}

func securityHeaders(next http.Handler, notifyOrigin string) http.Handler {
	csp := contentSecurityPolicy(notifyOrigin)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		// The camera reads the other device's QR code in Connect offline.
		h.Set("Permissions-Policy", "camera=(self), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}

// linkSecret signs the tokens senders take their links back with. It comes
// from the TURN secret, so it survives a restart without another setting;
// without one, the hub makes up a random one (links then survive a dropped
// connection, but not a restart).
func linkSecret(turnSecret string) []byte {
	if turnSecret == "" {
		return nil
	}
	mac := hmac.New(sha256.New, []byte(turnSecret))
	mac.Write([]byte("yourfile.here/link-secret"))
	return mac.Sum(nil)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	if v, err := time.ParseDuration(os.Getenv(key)); err == nil {
		return v
	}
	return fallback
}

// probe exits 0 if the server listening on addr answers /healthz.
func probe(addr string) int {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 1
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	client := http.Client{Timeout: 3 * time.Second}
	res, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return 1
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func envInt(key string, fallback int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return v
	}
	return fallback
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
