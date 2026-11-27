// Command server runs yourfile.here: it serves the web app and a small
// WebSocket signaling endpoint that introduces two browsers to each other.
// Files travel browser to browser over WebRTC and never touch this server.
package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path"
	"strconv"
	"strings"
	"syscall"
	"time"
)

//go:embed all:public
var publicFS embed.FS

// defaultICEServers are public STUN servers. Add a TURN server through
// ICE_SERVERS for people behind strict NATs.
const defaultICEServers = `[{"urls":["stun:stun.cloudflare.com:3478","stun:stun.l.google.com:19302"]}]`

func main() {
	addr := flag.String("addr", env("ADDR", ":8080"), "listen address")
	codeLength := flag.Int("code-length", envInt("CODE_LENGTH", 4), "characters in a share code")
	origins := flag.String("origins", env("ALLOWED_ORIGINS", ""), "comma-separated extra WebSocket origin patterns (same host is always allowed)")
	ipHeader := flag.String("ip-header", env("CLIENT_IP_HEADER", ""), "trusted header carrying the client IP, e.g. CF-Connecting-IP")
	iceServers := flag.String("ice-servers", env("ICE_SERVERS", defaultICEServers), "JSON array of RTCIceServer objects handed to browsers")
	debug := flag.Bool("debug", os.Getenv("DEBUG") != "", "verbose logging")
	flag.Parse()

	level := slog.LevelInfo
	if *debug {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	if !json.Valid([]byte(*iceServers)) {
		log.Error("ICE_SERVERS is not valid JSON")
		os.Exit(1)
	}

	hub := NewHub(HubConfig{
		CodeLength:     *codeLength,
		ClientIPHeader: *ipHeader,
		OriginPatterns: splitList(*origins),
	}, log)

	static, err := fs.Sub(publicFS, "public")
	if err != nil {
		log.Error("embedded web app missing", "err", err)
		os.Exit(1)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           newMux(hub, static, *iceServers),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go hub.Run(ctx)

	go func() {
		log.Info("listening", "addr", *addr)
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

func newMux(hub *Hub, static fs.FS, iceServers string) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /ws", hub)
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`{"iceServers":` + iceServers + `}`))
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		rooms, peers := hub.Stats()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]int{"rooms": rooms, "peers": peers})
	})
	mux.Handle("/", appHandler(static))
	return securityHeaders(mux)
}

// appHandler serves built assets and falls back to index.html, so share
// links like /k9x4 load the app.
func appHandler(static fs.FS) http.Handler {
	files := http.FileServerFS(static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name != "" && name != "index.html" {
			if info, err := fs.Stat(static, name); err == nil && !info.IsDir() {
				if strings.HasPrefix(name, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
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
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(index)
	})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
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
