package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type testDevice struct {
	t       *testing.T
	ws      *websocket.Conn
	id      string
	welcome lobbyEvent
	inbox   chan lobbyEvent
}

type lobbyEvent struct {
	Type   string          `json:"type"`
	Peer   string          `json:"peer"`
	From   string          `json:"from"`
	Code   string          `json:"code"`
	Key    string          `json:"key"`
	Name   string          `json:"name"`
	Reason string          `json:"reason"`
	Token  string          `json:"token"`
	Peers  []PeerView      `json:"peers"`
	Data   json.RawMessage `json:"data"`
	Role   string          `json:"role"`
}

func newTestLobby(t *testing.T) *httptest.Server {
	t.Helper()
	ipFor := func(r *http.Request) string { return r.Header.Get("X-Test-IP") }
	lobby := NewLobby(LobbyConfig{MaxFailures: 3}, ipFor, slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv := httptest.NewServer(lobby)
	t.Cleanup(srv.Close)
	return srv
}

func connectDevice(t *testing.T, srv *httptest.Server, ip, name string, pairKeys ...string) *testDevice {
	t.Helper()
	return connectWith(t, srv, ip, map[string]any{"type": "hello", "name": name, "device": "mobile", "platform": "iphone", "pairKeys": pairKeys})
}

func connectWith(t *testing.T, srv *httptest.Server, ip string, hello map[string]any) *testDevice {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"X-Test-IP": {ip}}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	d := &testDevice{t: t, ws: ws, inbox: make(chan lobbyEvent, 256)}
	// A canceled Read closes a coder/websocket connection, so one goroutine
	// owns reading and tests wait on the channel instead.
	go func() {
		defer close(d.inbox)
		for {
			_, data, err := ws.Read(context.Background())
			if err != nil {
				return
			}
			var e lobbyEvent
			if json.Unmarshal(data, &e) == nil {
				d.inbox <- e
			}
		}
	}()
	d.send(hello)
	d.welcome = d.next("welcome")
	d.id = d.welcome.Peer
	return d
}

// closed reports whether the server closed the connection within the time:
// the reader stops, and the inbox with it.
func (d *testDevice) closed(within time.Duration) bool {
	deadline := time.After(within)
	for {
		select {
		case _, open := <-d.inbox:
			if !open {
				return true
			}
		case <-deadline:
			return false
		}
	}
}

func (d *testDevice) send(v any) {
	d.t.Helper()
	b, _ := json.Marshal(v)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := d.ws.Write(ctx, websocket.MessageText, b); err != nil {
		d.t.Fatalf("write: %v", err)
	}
}

// next skips messages until one of the wanted type arrives.
func (d *testDevice) next(typ string) lobbyEvent {
	d.t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case e, ok := <-d.inbox:
			if !ok {
				d.t.Fatalf("connection closed while waiting for %q", typ)
			}
			if e.Type == typ {
				return e
			}
		case <-timeout:
			d.t.Fatalf("timed out waiting for %q", typ)
		}
	}
}

// quiet collects whatever arrives in the next 300 ms.
func (d *testDevice) quiet() []lobbyEvent {
	var got []lobbyEvent
	timeout := time.After(300 * time.Millisecond)
	for {
		select {
		case e, ok := <-d.inbox:
			if !ok {
				return got
			}
			got = append(got, e)
		case <-timeout:
			return got
		}
	}
}

// waitPeers reads peer lists until want(list) is true.
func (d *testDevice) waitPeers(want func([]PeerView) bool) []PeerView {
	d.t.Helper()
	for {
		e := d.next("peers")
		if want(e.Peers) {
			return e.Peers
		}
	}
}

func hasPeer(id string, via ...string) func([]PeerView) bool {
	return func(list []PeerView) bool {
		for _, p := range list {
			if p.ID == id {
				for _, v := range via {
					if !contains(p.Via, v) {
						return false
					}
				}
				return true
			}
		}
		return false
	}
}

func (d *testDevice) expectNoPeers() {
	d.t.Helper()
	for _, e := range d.quiet() {
		if e.Type == "peers" && len(e.Peers) > 0 {
			d.t.Fatalf("expected to see nobody, saw %+v", e.Peers)
		}
	}
}

func TestSameNetworkDevicesSeeEachOther(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "203.0.113.5", "Quiet Otter")
	b := connectDevice(t, srv, "203.0.113.5", "Red Owl")

	peers := a.waitPeers(hasPeer(b.id, "network"))
	if peers[0].Name != "Red Owl" || peers[0].Device != "mobile" || peers[0].Platform != "iphone" {
		t.Fatalf("unexpected view %+v", peers[0])
	}
	b.waitPeers(hasPeer(a.id, "network"))

	b.send(map[string]any{"type": "rename", "name": "  Blue\x07  Fox  "})
	a.waitPeers(func(l []PeerView) bool { return len(l) == 1 && l[0].Name == "Blue Fox" })

	b.ws.Close(websocket.StatusNormalClosure, "")
	a.waitPeers(func(l []PeerView) bool { return len(l) == 0 })
}

// A name can't hide characters that make it look like another device's.
func TestNamesLoseInvisibleCharacters(t *testing.T) {
	for in, want := range map[string]string{
		"Sam\u200b\u2019s iPhone":              "Sam\u2019s iPhone",                    // zero-width space
		"\u202eenohPi s'maS":                   "enohPi s'maS",                         // right-to-left override
		"Ali\u2066 Laptop\u2069":               "Ali Laptop",                           // isolates
		"\ufeffDesk\u00ad top\x07":             "Desk top",                             // byte order mark, soft hyphen, bell
		"\u0644\u067e\u200c\u062a\u0627\u067e": "\u0644\u067e\u200c\u062a\u0627\u067e", // Persian's half-space stays
		"\U0001f469\u200d\U0001f4bb Studio":    "\U0001f469\u200d\U0001f4bb Studio",    // and an emoji's joiner
		"\u200b\u200e":                         "Unnamed device",
	} {
		if got := cleanName(in); got != want {
			t.Errorf("cleanName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestUnknownPlatformIsLeftOut(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "203.0.113.8", "Quiet Otter")
	b := connectWith(t, srv, "203.0.113.8", map[string]any{"type": "hello", "name": "Odd", "device": "phone", "platform": "<b>BeOS</b>"})
	peers := a.waitPeers(hasPeer(b.id, "network"))
	if peers[0].Platform != "" || peers[0].Device != "desktop" {
		t.Fatalf("unexpected view %+v", peers[0])
	}
}

func TestVersionAndCapabilitiesArePassedOn(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "203.0.113.9", "Quiet Otter")
	b := connectWith(t, srv, "203.0.113.9", map[string]any{
		"type": "hello", "name": "App", "device": "mobile", "platform": "android",
		"v": 1, "caps": []string{"quic", "quic", "Not A Name", "", "lanes-2", strings.Repeat("x", 25)},
	})
	peers := a.waitPeers(hasPeer(b.id, "network"))
	if peers[0].V != 1 || strings.Join(peers[0].Caps, ",") != "quic,lanes-2" {
		t.Fatalf("unexpected view %+v", peers[0])
	}
	// A client that says neither (every one before 0.8.0) is shown with neither.
	peers = b.waitPeers(hasPeer(a.id, "network"))
	if peers[0].V != 0 || peers[0].Caps != nil {
		t.Fatalf("unexpected view %+v", peers[0])
	}
}

func TestIPv6DevicesGroupBySlash64(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "2001:db8:1:2:aaaa::1", "A")
	b := connectDevice(t, srv, "2001:db8:1:2:bbbb::9", "B")
	a.waitPeers(hasPeer(b.id, "network"))

	c := connectDevice(t, srv, "2001:db8:1:3::1", "C")
	c.expectNoPeers()
}

func TestDifferentNetworksStayApartUntilPaired(t *testing.T) {
	srv := newTestLobby(t)
	home := connectDevice(t, srv, "198.51.100.1", "Laptop")
	away := connectDevice(t, srv, "192.0.2.77", "Phone")
	away.expectNoPeers()

	home.send(map[string]any{"type": "pair-start"})
	code := home.next("pair-code").Code
	if len(code) != 6 {
		t.Fatalf("pair code %q", code)
	}

	away.send(map[string]any{"type": "pair-join", "code": "000000"})
	if away.next("pair-error").Reason == "" {
		t.Fatal("wrong code should explain itself")
	}

	away.send(map[string]any{"type": "pair-join", "code": code[:3] + " " + code[3:]})
	gotAway := away.next("paired")
	gotHome := home.next("paired")
	if gotAway.Key == "" || gotAway.Key != gotHome.Key || gotAway.Name != "Laptop" || gotHome.Name != "Phone" {
		t.Fatalf("pairing mismatch: %+v / %+v", gotAway, gotHome)
	}
	away.waitPeers(hasPeer(home.id, "paired"))

	// The code is single use.
	third := connectDevice(t, srv, "192.0.2.200", "Stranger")
	third.send(map[string]any{"type": "pair-join", "code": code})
	third.next("pair-error")

	// Pairing survives reconnecting with the stored key.
	away.ws.Close(websocket.StatusNormalClosure, "")
	back := connectDevice(t, srv, "192.0.2.99", "Phone", gotAway.Key)
	back.waitPeers(hasPeer(home.id, "paired"))

	// Unpairing on one side hides both.
	back.send(map[string]any{"type": "pair-keys", "pairKeys": []string{}})
	home.waitPeers(func(l []PeerView) bool { return len(l) == 0 })
}

// Two devices that pair end to end: the server matches them by the code and
// passes what they say to each other on, to each other alone, and never makes
// up a key. Paired, each sees which pair key they share.
func TestPairingEndToEnd(t *testing.T) {
	srv := newTestLobby(t)
	hello := func(name string) map[string]any {
		return map[string]any{"type": "hello", "name": name, "device": "mobile", "v": 1, "caps": []string{"retry", "pair2"}}
	}
	home := connectWith(t, srv, "198.51.100.1", hello("Laptop"))
	away := connectWith(t, srv, "192.0.2.77", hello("Phone"))
	other := connectWith(t, srv, "192.0.2.77", hello("Other"))
	home.send(map[string]any{"type": "pair-start"})
	code := home.next("pair-code").Code
	away.send(map[string]any{"type": "pair-join", "code": code})
	toHome := home.next("pair-match")
	toAway := away.next("pair-match")
	if toHome.Peer != away.id || toHome.Name != "Phone" || toHome.Role != "owner" ||
		toAway.Peer != home.id || toAway.Name != "Laptop" || toAway.Role != "joiner" {
		t.Fatalf("matched: %+v / %+v", toHome, toAway)
	}
	// What they say goes to each other, and nowhere else.
	home.send(map[string]any{"type": "pair-signal", "to": away.id, "data": map[string]any{"pair": "commit", "commit": "x"}})
	if got := away.next("pair-signal"); got.From != home.id || string(got.Data) != `{"commit":"x","pair":"commit"}` {
		t.Fatalf("passed on: %+v %s", got, got.Data)
	}
	other.send(map[string]any{"type": "pair-signal", "to": home.id, "data": map[string]any{"pair": "confirm"}})
	away.send(map[string]any{"type": "pair-signal", "to": other.id, "data": map[string]any{"pair": "confirm"}})
	for _, e := range append(home.quiet(), other.quiet()...) {
		if e.Type == "pair-signal" {
			t.Fatalf("passed on to the wrong device: %+v", e)
		}
	}
	// One leaving tells the other.
	_ = away.ws.Close(websocket.StatusNormalClosure, "")
	if got := home.next("pair-ended"); got.Peer != away.id {
		t.Fatalf("pair-ended %+v", got)
	}
	// Once one says it's done, nothing more is passed on, and leaving says nothing.
	desk := connectWith(t, srv, "198.51.100.9", hello("Desk"))
	tablet := connectWith(t, srv, "192.0.2.9", hello("Tablet"))
	desk.send(map[string]any{"type": "pair-start"})
	tablet.send(map[string]any{"type": "pair-join", "code": desk.next("pair-code").Code})
	desk.next("pair-match")
	tablet.next("pair-match")
	tablet.send(map[string]any{"type": "pair-done"})
	// Answered after pair-done, which has been seen to by then.
	tablet.send(map[string]any{"type": "room-create"})
	tablet.next("room")
	desk.send(map[string]any{"type": "pair-signal", "to": tablet.id, "data": map[string]any{"pair": "confirm"}})
	for _, e := range tablet.quiet() {
		if e.Type == "pair-signal" {
			t.Fatalf("passed on after pair-done: %+v", e)
		}
	}
	_ = tablet.ws.Close(websocket.StatusNormalClosure, "")
	for _, e := range desk.quiet() {
		if e.Type == "pair-ended" {
			t.Fatalf("told of one that was done: %+v", e)
		}
	}
	// Paired (by keys of their own making): each sees the key they share.
	key := strings.Repeat("ab", 32)
	a := connectWith(t, srv, "198.51.100.5", map[string]any{"type": "hello", "name": "A", "device": "mobile", "pairKeys": []string{key, strings.Repeat("cd", 32)}})
	b := connectWith(t, srv, "192.0.2.5", map[string]any{"type": "hello", "name": "B", "device": "mobile", "pairKeys": []string{key}})
	if peers := a.waitPeers(hasPeer(b.id, "paired")); len(peers[0].Pairs) != 1 || peers[0].Pairs[0] != key {
		t.Fatalf("shared pair keys: %+v", peers[0])
	}
}

// With a device that doesn't pair end to end, the server makes up the key, as before.
func TestPairingWithAnOlderDevice(t *testing.T) {
	srv := newTestLobby(t)
	home := connectWith(t, srv, "198.51.100.1", map[string]any{"type": "hello", "name": "Laptop", "device": "desktop", "caps": []string{"pair2"}})
	away := connectDevice(t, srv, "192.0.2.77", "Phone")
	home.send(map[string]any{"type": "pair-start"})
	away.send(map[string]any{"type": "pair-join", "code": home.next("pair-code").Code})
	if a, b := away.next("paired"), home.next("paired"); a.Key == "" || a.Key != b.Key {
		t.Fatalf("paired: %+v / %+v", a, b)
	}
}

func TestRooms(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "198.51.100.1", "A")
	b := connectDevice(t, srv, "192.0.2.1", "B")

	b.send(map[string]any{"type": "room-join", "code": "ZZZZZ"})
	b.next("room-error")

	a.send(map[string]any{"type": "room-create"})
	code := a.next("room").Code
	if len(code) != 5 || strings.ToUpper(code) != code {
		t.Fatalf("room code %q", code)
	}
	b.send(map[string]any{"type": "room-join", "code": strings.ToLower(code)})
	if got := b.next("room").Code; got != code {
		t.Fatalf("joined %q, want %q", got, code)
	}
	peers := b.waitPeers(hasPeer(a.id, "room"))
	if peers[0].Room != code {
		t.Fatalf("room not shown: %+v", peers[0])
	}

	a.send(map[string]any{"type": "room-leave"})
	b.waitPeers(func(l []PeerView) bool { return len(l) == 0 })
}

func TestSignalsOnlyBetweenVisibleDevices(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "198.51.100.1", "A")
	b := connectDevice(t, srv, "198.51.100.1", "B")
	stranger := connectDevice(t, srv, "192.0.2.1", "C")
	a.waitPeers(hasPeer(b.id))

	a.send(map[string]any{"type": "signal", "to": b.id, "data": map[string]string{"sdp": "x"}})
	got := b.next("signal")
	if got.From != a.id || string(got.Data) != `{"sdp":"x"}` {
		t.Fatalf("signal %+v", got)
	}

	stranger.send(map[string]any{"type": "signal", "to": b.id, "data": map[string]string{"sdp": "evil"}})
	for _, e := range b.quiet() {
		if strings.Contains(string(e.Data), "evil") {
			t.Fatal("a stranger's signal was relayed")
		}
	}
}

func TestWrongCodesAreRateLimited(t *testing.T) {
	srv := newTestLobby(t)
	owner := connectDevice(t, srv, "198.51.100.1", "Owner")
	owner.send(map[string]any{"type": "pair-start"})
	code := owner.next("pair-code").Code

	guesser := connectDevice(t, srv, "192.0.2.1", "Guesser")
	for i := 0; i < 3; i++ {
		guesser.send(map[string]any{"type": "pair-join", "code": "123"})
		guesser.next("pair-error")
	}
	guesser.send(map[string]any{"type": "pair-join", "code": code})
	if reason := guesser.next("pair-error").Reason; !strings.Contains(reason, "Too many") {
		t.Fatalf("expected a lockout, got %q", reason)
	}
}

func TestNetworkKey(t *testing.T) {
	cases := map[string]string{
		"203.0.113.9":          "203.0.113.9",
		"::ffff:203.0.113.9":   "203.0.113.9",
		"192.168.1.20":         "lan",
		"10.1.2.3":             "lan",
		"127.0.0.1":            "lan",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
	}
	for in, want := range cases {
		if got := networkKey(in); got != want {
			t.Errorf("networkKey(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAppKeysArePassedOnAndKnownToTheRelay(t *testing.T) {
	srv := newTestLobby(t)
	lobby := srv.Config.Handler.(*Lobby)
	key := strings.Repeat("Ab", 32)
	a := connectDevice(t, srv, "203.0.113.10", "Quiet Otter")
	b := connectWith(t, srv, "203.0.113.10", map[string]any{
		"type": "hello", "name": "App", "device": "mobile", "platform": "android", "v": 1, "caps": []string{"quic"}, "p2p": key,
	})
	peers := a.waitPeers(hasPeer(b.id, "network"))
	if peers[0].P2P != strings.ToLower(key) {
		t.Fatalf("unexpected view %+v", peers[0])
	}
	if peers = b.waitPeers(hasPeer(a.id, "network")); peers[0].P2P != "" {
		t.Fatalf("a page has no key: %+v", peers[0])
	}
	now := time.Now()
	if !lobby.KnowsKey(key, now) || lobby.KnowsKey(strings.Repeat("cd", 32), now) || lobby.KnowsKey("", now) {
		t.Fatal("the relay should let in the apps in nearby mode, and only them")
	}
	// After it leaves: for a while, then no more.
	b.ws.Close(websocket.StatusNormalClosure, "")
	a.waitPeers(func(peers []PeerView) bool { return len(peers) == 0 })
	if !lobby.KnowsKey(key, time.Now()) || lobby.KnowsKey(key, time.Now().Add(p2pGrace+time.Minute)) {
		t.Fatal("an app that left is let in for p2pGrace")
	}
	// A key that isn't one is left out.
	c := connectWith(t, srv, "203.0.113.10", map[string]any{"type": "hello", "name": "Odd", "device": "mobile", "p2p": "not-a-key"})
	if peers = a.waitPeers(hasPeer(c.id, "network")); peers[0].P2P != "" {
		t.Fatalf("unexpected view %+v", peers[0])
	}
}

// Apps that came and went are remembered for p2pGrace, then forgotten, and
// never more than maxRecentKeys of them: connections opened and closed again
// and again, each with a key of its own, mustn't fill the server's memory.
func TestKeysOfAppsThatLeftAreForgotten(t *testing.T) {
	srv := newTestLobby(t)
	lobby := srv.Config.Handler.(*Lobby)
	key := func(i int) string { return fmt.Sprintf("%064x", i) }
	for i := range 3 {
		d := connectWith(t, srv, "203.0.113.20", map[string]any{"type": "hello", "name": "App", "device": "mobile", "p2p": key(i)})
		if !lobby.KnowsKey(key(i), time.Now()) {
			t.Fatalf("app %d in nearby mode isn't known", i)
		}
		_ = d.ws.Close(websocket.StatusNormalClosure, "")
		if !d.closed(5 * time.Second) {
			t.Fatal("connection didn't close")
		}
	}
	waitFor(t, func() bool {
		lobby.mu.Lock()
		defer lobby.mu.Unlock()
		return lobby.left.len() == 3 && len(lobby.keys) == 0
	})
	// What the lobby's sweep does every 30 seconds, p2pGrace later.
	later := time.Now().Add(p2pGrace + time.Minute)
	lobby.mu.Lock()
	lobby.left.sweep(later.Add(-p2pGrace))
	remembered := lobby.left.len()
	lobby.mu.Unlock()
	if remembered != 0 || lobby.KnowsKey(key(0), later) {
		t.Fatalf("%d keys still remembered after p2pGrace", remembered)
	}

	// At most maxRecentKeys, the oldest going first; one added again stays.
	r := newRecentKeys(3)
	now := time.Now()
	for i := range 5 {
		r.add(key(i), now.Add(time.Duration(i)*time.Second))
		if i == 1 {
			r.add(key(0), now.Add(1500*time.Millisecond))
		}
		if i == 2 && !r.since(key(0), now) {
			t.Fatal("a key added again went with its older entry")
		}
	}
	if r.len() > 3 || len(r.order) > 3 {
		t.Fatalf("remembered %d keys (%d entries), want at most 3", r.len(), len(r.order))
	}
	for i, want := range []bool{false, false, true, true, true} {
		if got := r.since(key(i), now); got != want {
			t.Fatalf("key %d remembered: %v, want %v", i, got, want)
		}
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
