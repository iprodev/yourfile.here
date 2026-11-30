package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io/fs"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Link previews: what WhatsApp, Telegram, Facebook, X, Slack and the rest
// show for a link to the app comes from Open Graph tags in the page, read
// by a crawler that doesn't run scripts. So the server writes them into
// index.html as it serves it, in place of the part between previewStart and
// previewEnd: the home page's for any page, the shared link's for /<code>,
// in the language asked for. The texts and the picture come from og.json,
// which the web build writes (web/src/lib/preview.ts, web/vite.config.ts).

const (
	previewStart = "<!-- preview -->"
	previewEnd   = "<!-- /preview -->"
	siteName     = "yourfile.here"
)

// sharePath is a shared link's path, as the app reads it (web/src/App.tsx).
var sharePath = regexp.MustCompile(`(?i)^/([a-z0-9]{3,12})/?$`)

// kurdishArabic is Sorani written as Kurdish with a script or region: ku-Arab, ku-IQ, ku-IR.
var kurdishArabic = regexp.MustCompile(`[-_](arab|iq|ir)\b`)

type previewImage struct {
	Path   string `json:"path"`
	Type   string `json:"type"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type previewTexts struct {
	Locale           string `json:"locale"`
	Dir              string `json:"dir"`
	Title            string `json:"title"`
	Description      string `json:"description"`
	ShareTitle       string `json:"shareTitle"`
	ShareDescription string `json:"shareDescription"`
	ImageAlt         string `json:"imageAlt"`
}

type previews struct {
	image previewImage
	langs map[string]previewTexts
	codes []string // the languages, sorted
	// origin is the site's public address, like https://yourfile.here; empty
	// means the address each request came to.
	origin string
}

// loadPreviews reads og.json from the built app. Without one (a build from
// before it, or the tests) pages are served as they are.
func loadPreviews(static fs.FS, origin string) (*previews, error) {
	data, err := fs.ReadFile(static, "og.json")
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var file struct {
		Image previewImage            `json:"image"`
		Langs map[string]previewTexts `json:"langs"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, fmt.Errorf("og.json: %w", err)
	}
	if _, ok := file.Langs["en"]; !ok || file.Image.Path == "" {
		return nil, errors.New("og.json: no English texts or no picture")
	}
	p := &previews{image: file.Image, langs: file.Langs, origin: origin}
	for code := range file.Langs {
		p.codes = append(p.codes, code)
	}
	sort.Strings(p.codes)
	return p, nil
}

// publicOrigin checks PUBLIC_URL: an http or https address with nothing
// after the host. It returns it without a trailing slash.
func publicOrigin(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return "", fmt.Errorf("PUBLIC_URL %q: want an address like https://yourfile.here", raw)
	}
	return u.Scheme + "://" + u.Host, nil
}

// originOf is the address a request came to, when PUBLIC_URL isn't set.
func originOf(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]), "https") {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

// langFor picks the preview's language: ?lang= (the app's own codes, as in
// the hreflang links), Facebook's fb_locale and X-Facebook-Locale, then
// Accept-Language (WhatsApp and iMessage make the preview on the sender's
// phone, in its language); English if none of those has one.
// fromLink says whether it came from the address itself.
func (p *previews) langFor(r *http.Request) (code string, fromLink bool) {
	q := r.URL.Query()
	if code := q.Get("lang"); code != "" {
		if _, ok := p.langs[code]; ok {
			return code, true
		}
	}
	for _, tag := range []string{q.Get("fb_locale"), r.Header.Get("X-Facebook-Locale")} {
		if code := p.match(tag); code != "" {
			return code, false
		}
	}
	for _, tag := range acceptedLanguages(r.Header.Get("Accept-Language")) {
		if code := p.match(tag); code != "" {
			return code, false
		}
	}
	return "en", false
}

// match is the app's language for a language tag (as detectLang in
// web/src/lib/i18n.ts), or "".
func (p *previews) match(tag string) string {
	tag = strings.ToLower(strings.TrimSpace(tag))
	if tag == "" {
		return ""
	}
	base, _, _ := strings.Cut(strings.ReplaceAll(tag, "_", "-"), "-")
	code := base
	switch {
	// Kurdish: Sorani (Arabic script, Iraq and Iran; Facebook's cb_IQ) or Kurmanji.
	case base == "ckb" || base == "cb" || (base == "ku" && kurdishArabic.MatchString(tag)):
		code = "ckb"
	case base == "kmr" || base == "ku":
		code = "kmr"
	case base == "prs":
		code = "fa"
	}
	if _, ok := p.langs[code]; ok {
		return code
	}
	return ""
}

// acceptedLanguages lists an Accept-Language header's tags, most wanted first.
func acceptedLanguages(header string) []string {
	type wanted struct {
		tag string
		q   float64
	}
	var list []wanted
	for _, part := range strings.Split(header, ",") {
		tag, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if tag == "" || tag == "*" {
			continue
		}
		q := 1.0
		if v, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				q = f
			}
		}
		if q > 0 {
			list = append(list, wanted{tag, q})
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].q > list[j].q })
	tags := make([]string, len(list))
	for i, w := range list {
		tags[i] = w.tag
	}
	return tags
}

// page is index.html with the tags for this request in it.
func (p *previews) page(index []byte, r *http.Request) []byte {
	start := bytes.Index(index, []byte(previewStart))
	end := bytes.Index(index, []byte(previewEnd))
	if start < 0 || end < start {
		return index
	}
	code, fromLink := p.langFor(r)
	texts := p.langs[code]
	origin := p.origin
	if origin == "" {
		origin = originOf(r)
	}
	query := ""
	if fromLink {
		query = "?lang=" + url.QueryEscape(code)
	}

	var b strings.Builder
	meta := func(attr, key, value string) {
		fmt.Fprintf(&b, "<meta %s=\"%s\" content=\"%s\" />\n    ", attr, key, html.EscapeString(value))
	}
	link := func(rel, href string, extra string) {
		fmt.Fprintf(&b, "<link rel=\"%s\"%s href=\"%s\" />\n    ", rel, extra, html.EscapeString(href))
	}

	title, description, address := texts.Title, texts.Description, origin+"/"+query
	if m := sharePath.FindStringSubmatch(r.URL.Path); m != nil {
		// A shared link: there's nothing to find there once it's gone.
		title, description, address = texts.ShareTitle, texts.ShareDescription, origin+"/"+strings.ToLower(m[1])+query
		meta("name", "robots", "noindex")
	} else {
		link("canonical", address, "")
		for _, c := range p.codes {
			link("alternate", origin+"/?lang="+url.QueryEscape(c), fmt.Sprintf(" hreflang=\"%s\"", html.EscapeString(c)))
		}
		link("alternate", origin+"/", ` hreflang="x-default"`)
	}
	image := origin + p.image.Path

	meta("name", "description", description)
	meta("property", "og:type", "website")
	meta("property", "og:site_name", siteName)
	meta("property", "og:url", address)
	meta("property", "og:title", title)
	meta("property", "og:description", description)
	meta("property", "og:locale", texts.Locale)
	for _, c := range p.codes {
		if c != code && p.langs[c].Locale != "" {
			meta("property", "og:locale:alternate", p.langs[c].Locale)
		}
	}
	meta("property", "og:image", image)
	if strings.HasPrefix(image, "https://") {
		meta("property", "og:image:secure_url", image)
	}
	meta("property", "og:image:type", p.image.Type)
	meta("property", "og:image:width", strconv.Itoa(p.image.Width))
	meta("property", "og:image:height", strconv.Itoa(p.image.Height))
	meta("property", "og:image:alt", texts.ImageAlt)
	meta("name", "twitter:card", "summary_large_image")
	meta("name", "twitter:title", title)
	meta("name", "twitter:description", description)
	meta("name", "twitter:image", image)
	meta("name", "twitter:image:alt", texts.ImageAlt)

	out := make([]byte, 0, len(index)+b.Len())
	out = append(out, index[:start]...)
	out = append(out, strings.TrimRight(b.String(), " \n")...)
	out = append(out, index[end+len(previewEnd):]...)
	// The page's language too, for search engines; the app sets it again
	// when it starts, from the person's own choice if they made one.
	dir := texts.Dir
	if dir != "rtl" {
		dir = "ltr"
	}
	return bytes.Replace(out, []byte(`<html lang="en">`), fmt.Appendf(nil, `<html lang="%s" dir="%s">`, html.EscapeString(code), dir), 1)
}
