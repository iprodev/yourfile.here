package main

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
)

const testIndex = `<!doctype html>
<html lang="en">
  <head>
    <title>yourfile.here</title>
    <!-- preview -->
    <meta name="description" content="built-in" />
    <!-- /preview -->
  </head>
  <body><div id="root"></div></body>
</html>`

const testPreviews = `{
 "image": {"path": "/og.jpg?v=abc", "type": "image/jpeg", "width": 1200, "height": 630},
 "langs": {
  "en": {"locale": "en_US", "dir": "ltr", "title": "Send files", "description": "Any file.", "shareTitle": "Your file. Here.", "shareDescription": "Someone is sharing.", "imageAlt": "A smiling file"},
  "fa": {"locale": "fa_IR", "dir": "rtl", "title": "فایل بفرستید", "description": "هر فایلی.", "shareTitle": "فایل شما. همین‌جا.", "shareDescription": "کسی چیزی می‌فرستد.", "imageAlt": "فایل خندان"},
  "ckb": {"locale": "cb_IQ", "dir": "rtl", "title": "ckb", "description": "ckb", "shareTitle": "ckb", "shareDescription": "ckb", "imageAlt": "ckb"},
  "kmr": {"locale": "ku_TR", "dir": "ltr", "title": "kmr", "description": "kmr", "shareTitle": "kmr", "shareDescription": "kmr", "imageAlt": "kmr"},
  "sv": {"locale": "sv_SE", "dir": "ltr", "title": "Skicka \"filer\" <nu> & här", "description": "sv", "shareTitle": "sv", "shareDescription": "sv", "imageAlt": "sv"}
 }
}`

func testStatic() fstest.MapFS {
	return fstest.MapFS{
		"index.html": {Data: []byte(testIndex)},
		"og.json":    {Data: []byte(testPreviews)},
		"og.jpg":     {Data: []byte("jpeg")},
	}
}

func mustPreviews(t *testing.T, origin string) *previews {
	t.Helper()
	p, err := loadPreviews(testStatic(), origin)
	if err != nil || p == nil {
		t.Fatalf("loadPreviews: %v, %v", p, err)
	}
	return p
}

func TestPublicOrigin(t *testing.T) {
	good := map[string]string{
		"":                          "",
		"https://yourfile.here":     "https://yourfile.here",
		"https://yourfile.here/":    "https://yourfile.here",
		"http://localhost:8080":     "http://localhost:8080",
		"https://files.example.com": "https://files.example.com",
	}
	for raw, want := range good {
		if got, err := publicOrigin(raw); err != nil || got != want {
			t.Errorf("publicOrigin(%q) = %q, %v; want %q", raw, got, err, want)
		}
	}
	for _, raw := range []string{"yourfile.here", "ftp://yourfile.here", "https://yourfile.here/app", "https://yourfile.here/?a=1", "https://u:p@yourfile.here", "https://"} {
		if _, err := publicOrigin(raw); err == nil {
			t.Errorf("publicOrigin(%q) accepted", raw)
		}
	}
}

func TestAcceptedLanguages(t *testing.T) {
	got := acceptedLanguages("de;q=0.1, fa-IR, sv;q=0.8, *;q=0.5, en;q=0, fr-CA;q=0.8")
	want := []string{"fa-IR", "sv", "fr-CA", "de"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestPreviewLanguage(t *testing.T) {
	p := mustPreviews(t, "")
	cases := []struct {
		url, accept, facebook string
		want                  string
		fromLink              bool
	}{
		{"/", "", "", "en", false},
		{"/?lang=fa", "sv", "", "fa", true},
		// Not one of the app's languages: the next thing decides.
		{"/?lang=zz", "sv-SE,en;q=0.5", "", "sv", false},
		{"/?fb_locale=cb_IQ", "", "", "ckb", false},
		{"/", "", "ku_TR", "kmr", false},
		{"/", "ku-IQ", "", "ckb", false},
		{"/", "ku-Arab", "", "ckb", false},
		{"/", "ku", "", "kmr", false},
		{"/", "prs-AF", "", "fa", false},
		{"/", "de;q=0.9, fa;q=0.95", "", "fa", false},
		{"/", "zh-CN, ja", "", "en", false},
	}
	for _, c := range cases {
		r := httptest.NewRequest(http.MethodGet, c.url, nil)
		if c.accept != "" {
			r.Header.Set("Accept-Language", c.accept)
		}
		if c.facebook != "" {
			r.Header.Set("X-Facebook-Locale", c.facebook)
		}
		if got, fromLink := p.langFor(r); got != c.want || fromLink != c.fromLink {
			t.Errorf("%s (Accept-Language %q, X-Facebook-Locale %q): %s %v, want %s %v", c.url, c.accept, c.facebook, got, fromLink, c.want, c.fromLink)
		}
	}
}

func get(t *testing.T, h http.Handler, url string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, url, nil)
	for k, v := range header {
		r.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func hasAll(t *testing.T, what, body string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(body, want) {
			t.Errorf("%s: no %s in\n%s", what, want, body)
		}
	}
}

func lacks(t *testing.T, what, body string, unwanted ...string) {
	t.Helper()
	for _, s := range unwanted {
		if strings.Contains(body, s) {
			t.Errorf("%s: %s shouldn't be in\n%s", what, s, body)
		}
	}
}

func TestPreviewHomePage(t *testing.T) {
	h := appHandler(testStatic(), mustPreviews(t, "https://yourfile.here"))
	rec := get(t, h, "/", map[string]string{"Accept-Language": "fa-IR,fa;q=0.9,en;q=0.8"})
	body := rec.Body.String()
	hasAll(t, "home", body,
		`<html lang="fa" dir="rtl">`,
		`<meta name="description" content="هر فایلی." />`,
		`<link rel="canonical" href="https://yourfile.here/" />`,
		`<link rel="alternate" hreflang="fa" href="https://yourfile.here/?lang=fa" />`,
		`<link rel="alternate" hreflang="x-default" href="https://yourfile.here/" />`,
		`<meta property="og:type" content="website" />`,
		`<meta property="og:site_name" content="yourfile.here" />`,
		`<meta property="og:url" content="https://yourfile.here/" />`,
		`<meta property="og:title" content="فایل بفرستید" />`,
		`<meta property="og:description" content="هر فایلی." />`,
		`<meta property="og:locale" content="fa_IR" />`,
		`<meta property="og:locale:alternate" content="en_US" />`,
		`<meta property="og:locale:alternate" content="cb_IQ" />`,
		`<meta property="og:image" content="https://yourfile.here/og.jpg?v=abc" />`,
		`<meta property="og:image:secure_url" content="https://yourfile.here/og.jpg?v=abc" />`,
		`<meta property="og:image:type" content="image/jpeg" />`,
		`<meta property="og:image:width" content="1200" />`,
		`<meta property="og:image:height" content="630" />`,
		`<meta property="og:image:alt" content="فایل خندان" />`,
		`<meta name="twitter:card" content="summary_large_image" />`,
		`<meta name="twitter:title" content="فایل بفرستید" />`,
		`<meta name="twitter:image" content="https://yourfile.here/og.jpg?v=abc" />`,
		`<div id="root"></div>`,
	)
	lacks(t, "home", body, "built-in", "<!-- preview -->", "<!-- /preview -->", `og:locale:alternate" content="fa_IR"`, "robots")
	if strings.Count(body, `name="description"`) != 1 {
		t.Errorf("home: not one description")
	}
	if got := rec.Header().Get("Vary"); got != "Accept-Language" {
		t.Errorf("Vary %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
		t.Errorf("Cache-Control %q", got)
	}

	// Asked for in the address: the address keeps saying so.
	body = get(t, h, "/?lang=sv", nil).Body.String()
	hasAll(t, "?lang=sv", body,
		`<link rel="canonical" href="https://yourfile.here/?lang=sv" />`,
		`<meta property="og:url" content="https://yourfile.here/?lang=sv" />`,
		// Texts are escaped.
		`<meta property="og:title" content="Skicka &#34;filer&#34; &lt;nu&gt; &amp; här" />`,
		`<html lang="sv" dir="ltr">`,
	)
}

func TestPreviewSharedLink(t *testing.T) {
	h := appHandler(testStatic(), mustPreviews(t, "https://yourfile.here"))
	body := get(t, h, "/K9X4?lang=fa", nil).Body.String()
	hasAll(t, "shared link", body,
		`<meta name="robots" content="noindex" />`,
		`<meta property="og:url" content="https://yourfile.here/k9x4?lang=fa" />`,
		`<meta property="og:title" content="فایل شما. همین‌جا." />`,
		`<meta property="og:description" content="کسی چیزی می‌فرستد." />`,
		`<meta name="twitter:description" content="کسی چیزی می‌فرستد." />`,
	)
	lacks(t, "shared link", body, `rel="canonical"`, `hreflang`)

	body = get(t, h, "/k9x4/", nil).Body.String()
	hasAll(t, "shared link, English", body, `<meta property="og:url" content="https://yourfile.here/k9x4" />`, `content="Your file. Here."`)
}

func TestPreviewOriginFromRequest(t *testing.T) {
	h := appHandler(testStatic(), mustPreviews(t, ""))
	body := get(t, h, "/", map[string]string{"X-Forwarded-Proto": "https"}).Body.String()
	hasAll(t, "behind a proxy", body, `<meta property="og:image" content="https://example.com/og.jpg?v=abc" />`)
	body = get(t, h, "/", nil).Body.String()
	hasAll(t, "plain http", body, `<meta property="og:image" content="http://example.com/og.jpg?v=abc" />`)
	lacks(t, "plain http", body, "secure_url")
}

func TestPreviewPicture(t *testing.T) {
	h := appHandler(testStatic(), mustPreviews(t, ""))
	rec := get(t, h, "/og.jpg?v=abc", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "jpeg" {
		t.Fatalf("og.jpg: %d %q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "public, max-age=604800" {
		t.Errorf("og.jpg Cache-Control %q", got)
	}
}

func TestPreviewsMissingOrBroken(t *testing.T) {
	static := testStatic()
	delete(static, "og.json")
	if p, err := loadPreviews(static, ""); p != nil || err != nil {
		t.Errorf("no og.json: %v, %v", p, err)
	}
	// Without previews the page is served as built.
	if body := get(t, appHandler(static, nil), "/", nil).Body.String(); body != testIndex {
		t.Errorf("page changed without previews:\n%s", body)
	}
	for _, data := range []string{"{", `{"image": {"path": "/og.jpg"}, "langs": {"fa": {}}}`, `{"langs": {"en": {}}}`} {
		static["og.json"] = &fstest.MapFile{Data: []byte(data)}
		if _, err := loadPreviews(static, ""); err == nil {
			t.Errorf("og.json %s accepted", data)
		}
	}
	// A page without the markers is left alone.
	p := mustPreviews(t, "")
	plain := []byte("<!doctype html><title>app</title>")
	if got := p.page(plain, httptest.NewRequest(http.MethodGet, "/", nil)); string(got) != string(plain) {
		t.Errorf("page without markers changed: %s", got)
	}
}
