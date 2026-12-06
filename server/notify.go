package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// The site's announcements (a new version, maintenance tonight) and its
// statistics come from NotifyCenter, a notification service the site's owner
// runs (github.com/iprodev/NotifyCenter). NOTIFY_URL is its address and
// NOTIFY_KEY the site's public key there: pk_…, which is made to be seen by
// browsers. Browsers and apps get both from GET /api/notify and talk to it
// themselves; the page's Content-Security-Policy lets them reach it and
// nothing else. Without them, there are no announcements and no statistics.
type notifyConfig struct {
	Server string `json:"server"`
	Key    string `json:"key"`
}

var notifyKeyPattern = regexp.MustCompile(`^pk_[A-Za-z0-9_-]{8,128}$`)

// parseNotify checks NOTIFY_URL and NOTIFY_KEY: nil when neither is set.
// The key itself never goes into an error.
func parseNotify(rawURL, key string) (*notifyConfig, error) {
	rawURL, key = strings.TrimSpace(rawURL), strings.TrimSpace(key)
	if rawURL == "" && key == "" {
		return nil, nil
	}
	if rawURL == "" || key == "" {
		return nil, errors.New("NOTIFY_URL and NOTIFY_KEY go together: set both, or neither")
	}
	if strings.HasPrefix(key, "sk_") {
		return nil, errors.New("NOTIFY_KEY is a secret key (sk_…), which must never reach browsers: set the site's public key (pk_…) instead, and change the secret one in NotifyCenter")
	}
	if !notifyKeyPattern.MatchString(key) {
		return nil, errors.New("NOTIFY_KEY: want the site's public key in NotifyCenter, pk_…")
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil ||
		!(u.Scheme == "https" || (u.Scheme == "http" && localHost(u.Hostname()))) {
		return nil, fmt.Errorf("NOTIFY_URL %q: want an address like https://notify.example.com", rawURL)
	}
	return &notifyConfig{Server: u.Scheme + "://" + u.Host, Key: key}, nil
}

// localHost says whether a host name is this machine's, where plain HTTP is
// fine (tests, a service run alongside).
func localHost(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// origin is where pages may connect to and load pictures from for it: "" when
// it isn't set.
func (c *notifyConfig) origin() string {
	if c == nil {
		return ""
	}
	return c.Server
}

// ServeHTTP answers GET /api/notify: the service's address and the public
// key, or 204 No Content when the site has none.
func (c *notifyConfig) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "public, max-age=300")
	if c == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(c)
}

// contentSecurityPolicy is the pages' policy: everything from the site
// itself, and the notification service's address for connections and
// pictures when there is one.
func contentSecurityPolicy(notifyOrigin string) string {
	extra := ""
	if notifyOrigin != "" {
		extra = " " + notifyOrigin
	}
	return "default-src 'self'; connect-src 'self'" + extra + "; img-src 'self' data: blob:" + extra +
		"; media-src blob:; style-src 'self'; script-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
}
