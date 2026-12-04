package main

import (
	"context"
	"encoding/json"
	"errors"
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

// A hub that takes the client address from X-Test-IP, like the real one
// takes it from nginx's X-Real-IP. It has been running a while, so links it
// doesn't know are gone.
func newHubWith(t *testing.T, cfg HubConfig) (*Hub, *httptest.Server) {
	t.Helper()
	return startHub(t, cfg, time.Now().Add(-time.Hour))
}

// newRestartedHub has only just started: its senders may still be coming back.
func newRestartedHub(t *testing.T, cfg HubConfig) (*Hub, *httptest.Server) {
	t.Helper()
	return startHub(t, cfg, time.Now())
}

func startHub(t *testing.T, cfg HubConfig, started time.Time) (*Hub, *httptest.Server) {
	t.Helper()
	cfg.ClientIPHeader = "X-Test-IP"
	if cfg.CodeLength == 0 {
		cfg.CodeLength = 5
	}
	hub := NewHub(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	hub.started = started
	srv := httptest.NewServer(hub)
	t.Cleanup(srv.Close)
	return hub, srv
}

func dialFrom(t *testing.T, srv *httptest.Server, ip, query string) (*websocket.Conn, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?" + query
	c, res, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"X-Test-IP": {ip}}})
	if err != nil {
		if res != nil {
			return nil, errors.New(res.Status)
		}
		return nil, err
	}
	t.Cleanup(func() { c.CloseNow() })
	return c, nil
}

func mustDialFrom(t *testing.T, srv *httptest.Server, ip, query string) *websocket.Conn {
	t.Helper()
	c, err := dialFrom(t, srv, ip, query)
	if err != nil {
		t.Fatalf("dial %s: %v", query, err)
	}
	return c
}

type roomReply struct {
	Type  string   `json:"type"`
	Code  string   `json:"code"`
	Token string   `json:"token"`
	Peers []string `json:"peers"`
}

func recvRoom(t *testing.T, c *websocket.Conn) roomReply {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var r roomReply
	if err := json.Unmarshal(data, &r); err != nil || r.Type != "room" {
		t.Fatalf("want a room message, got %s", data)
	}
	return r
}

// waitClosed reads until the connection ends; true if it did within the time.
func waitClosed(c *websocket.Conn, within time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	for {
		if _, _, err := c.Read(ctx); err != nil {
			return ctx.Err() == nil
		}
	}
}

func TestLinkSurvivesADroppedConnection(t *testing.T) {
	_, srv := newHubWith(t, HubConfig{})
	sender := mustDialFrom(t, srv, "198.51.100.1", "role=sender")
	link := recvRoom(t, sender)
	if len(link.Code) != 5 || link.Token == "" {
		t.Fatalf("unexpected room %+v", link)
	}
	early := mustDialFrom(t, srv, "203.0.113.5", "role=receiver&code="+link.Code)
	expect(t, recv(t, early), "joined")
	expect(t, recv(t, sender), "peer-joined")

	// The connection dies without a goodbye (a network change, a phone asleep).
	sender.CloseNow()
	expect(t, recv(t, early), "sender-away")

	// Someone opens the link meanwhile: they wait, and are told why.
	late := mustDialFrom(t, srv, "192.0.2.9", "role=receiver&code="+link.Code)
	expect(t, recv(t, late), "joined")
	expect(t, recv(t, late), "sender-away")

	// A wrong token can't take the link.
	thief := mustDialFrom(t, srv, "192.0.2.66", "role=sender&code="+link.Code+"&token=AAAAAAAAAAAAAAAAAAAAAA")
	expect(t, recv(t, thief), "gone")

	// The sender comes back, from another network, and learns who is waiting.
	back := mustDialFrom(t, srv, "100.64.1.2", "role=sender&code="+link.Code+"&token="+link.Token)
	again := recvRoom(t, back)
	if again.Code != link.Code || len(again.Peers) != 2 {
		t.Fatalf("taken back as %+v", again)
	}
	expect(t, recv(t, early), "sender-back")
	expect(t, recv(t, late), "sender-back")

	// Signaling works again, both ways.
	sendJSON(t, late, envelope{Type: "signal", Data: json.RawMessage(`{"sdp":"x"}`)})
	if got := expect(t, recv(t, back), "signal"); got.From == "" {
		t.Fatalf("signal without sender %+v", got)
	}

	// Stop sharing ends it for good, at once.
	sendJSON(t, back, envelope{Type: "stop"})
	expect(t, recv(t, early), "sender-left")
	gone := mustDialFrom(t, srv, "198.51.100.1", "role=sender&code="+link.Code+"&token="+link.Token)
	expect(t, recv(t, gone), "gone")
}

func TestLinkEndsWhenTheSenderDoesntComeBack(t *testing.T) {
	_, srv := newHubWith(t, HubConfig{Grace: 200 * time.Millisecond})
	sender := mustDialFrom(t, srv, "198.51.100.1", "role=sender")
	link := recvRoom(t, sender)
	receiver := mustDialFrom(t, srv, "203.0.113.5", "role=receiver&code="+link.Code)
	expect(t, recv(t, receiver), "joined")
	sender.CloseNow()
	expect(t, recv(t, receiver), "sender-away")
	expect(t, recv(t, receiver), "sender-left")
}

func TestLinkSurvivesARestart(t *testing.T) {
	secret := []byte("the same secret both times")
	_, first := newHubWith(t, HubConfig{LinkSecret: secret})
	link := recvRoom(t, mustDialFrom(t, first, "198.51.100.1", "role=sender"))
	first.Close()

	_, second := newRestartedHub(t, HubConfig{LinkSecret: secret})
	// A recipient who opens the link before its sender is back is asked to wait...
	receiver := mustDialFrom(t, second, "203.0.113.5", "role=receiver&code="+link.Code)
	expect(t, recv(t, receiver), "wait")
	// ...and answered while it does.
	sendJSON(t, receiver, envelope{Type: "ping"})
	expect(t, recv(t, receiver), "pong")

	back := mustDialFrom(t, second, "198.51.100.1", "role=sender&code="+link.Code+"&token="+link.Token)
	if got := recvRoom(t, back); got.Code != link.Code {
		t.Fatalf("came back as %q, want %q", got.Code, link.Code)
	}
	expect(t, recv(t, receiver), "joined")
	expect(t, recv(t, back), "peer-joined")

	// A link that took the code while its old sender was away keeps it: the
	// old sender's token is for the old link.
	third, srv3 := newRestartedHub(t, HubConfig{LinkSecret: secret})
	newer := mustDialFrom(t, srv3, "198.51.100.2", "role=sender&code="+link.Code+"&token="+third.newToken(link.Code))
	expect(t, recv(t, newer), "room")
	expect(t, recv(t, mustDialFrom(t, srv3, "198.51.100.1", "role=sender&code="+link.Code+"&token="+link.Token)), "gone")
	sendJSON(t, newer, envelope{Type: "ping"})
	expect(t, recv(t, newer), "pong")

	// Another server's token is worth nothing here.
	_, other := newHubWith(t, HubConfig{LinkSecret: []byte("another secret")})
	expect(t, recv(t, mustDialFrom(t, other, "198.51.100.1", "role=sender&code="+link.Code+"&token="+link.Token)), "gone")
}

func TestWaitingCanStillBeTurnedAway(t *testing.T) {
	_, srv := newRestartedHub(t, HubConfig{MaxFailures: 2})
	// Leaving while held counts as a wrong guess...
	for _, code := range []string{"zzzza", "zzzzb"} {
		c := mustDialFrom(t, srv, "2001:db8:1:2::1", "role=receiver&code="+code)
		expect(t, recv(t, c), "wait")
		c.Close(websocket.StatusNormalClosure, "")
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		c := mustDialFrom(t, srv, "2001:db8:1:2::9", "role=receiver&code=zzzzc")
		if got := recv(t, c); got.Type == "limited" {
			break
		} else if time.Now().After(deadline) {
			t.Fatalf("two abandoned waits still let the network in: %q", got.Type)
		}
		c.CloseNow()
		time.Sleep(20 * time.Millisecond)
	}
	// ...and a link whose sender never comes back is gone once the wait is over.
	_, srv = newRestartedHub(t, HubConfig{Grace: time.Second})
	c := mustDialFrom(t, srv, "198.51.100.7", "role=receiver&code=yyyyy")
	expect(t, recv(t, c), "wait")
	expect(t, recv(t, c), "gone")
}

func TestWrongLinkCodesAreLimitedPerNetwork(t *testing.T) {
	_, srv := newHubWith(t, HubConfig{MaxFailures: 3})
	link := recvRoom(t, mustDialFrom(t, srv, "198.51.100.1", "role=sender"))
	// Three guesses from three addresses of one IPv6 /64...
	for i, ip := range []string{"2001:db8:5:6::1", "2001:db8:5:6::2", "2001:db8:5:6::3"} {
		c := mustDialFrom(t, srv, ip, "role=receiver&code=zzzz"+string(rune('a'+i)))
		expect(t, recv(t, c), "gone")
	}
	// ...and the right code from a fourth no longer gets in.
	c := mustDialFrom(t, srv, "2001:db8:5:6::4", "role=receiver&code="+link.Code)
	expect(t, recv(t, c), "limited")
	// Another network still can.
	ok := mustDialFrom(t, srv, "2001:db8:5:7::1", "role=receiver&code="+link.Code)
	expect(t, recv(t, ok), "joined")
}

// An old link, opened again and again, is no guess: only codes that never
// were count.
func TestEndedLinksAreNoWrongGuesses(t *testing.T) {
	hub, srv := newHubWith(t, HubConfig{MaxFailures: 2})
	sender := mustDialFrom(t, srv, "198.51.100.1", "role=sender")
	code := expect(t, recv(t, sender), "room").Code
	sender.Close(websocket.StatusNormalClosure, "tab closed")
	waitFor(t, func() bool {
		hub.mu.Lock()
		defer hub.mu.Unlock()
		_, dead := hub.tombstones[code]
		return dead
	})
	for range 4 {
		expect(t, recv(t, mustDialFrom(t, srv, "203.0.113.9", "role=receiver&code="+code)), "gone")
	}
	for range 2 {
		expect(t, recv(t, mustDialFrom(t, srv, "203.0.113.9", "role=receiver&code=zzzzz")), "gone")
	}
	expect(t, recv(t, mustDialFrom(t, srv, "203.0.113.9", "role=receiver&code="+code)), "limited")
}

func TestConnectionsAreCappedPerNetwork(t *testing.T) {
	limits := newConnLimits(100, 2)
	_, srv := newHubWith(t, HubConfig{Limits: limits})
	mustDialFrom(t, srv, "2001:db8:9:9::1", "role=receiver&code=aaaaa")
	mustDialFrom(t, srv, "2001:db8:9:9::2", "role=receiver&code=aaaaa")
	if _, err := dialFrom(t, srv, "2001:db8:9:9::3", "role=receiver&code=aaaaa"); err == nil || !strings.Contains(err.Error(), "429") {
		t.Fatalf("third connection from the same /64: %v", err)
	}
	mustDialFrom(t, srv, "198.51.100.200", "role=receiver&code=aaaaa")
}

func TestZeroLimitsMeanTheDefaults(t *testing.T) {
	l := newConnLimits(0, -1)
	if l.maxTotal != defaultMaxConnections || l.maxPerNet != defaultMaxConnectionsPerNet {
		t.Fatalf("got %d and %d", l.maxTotal, l.maxPerNet)
	}
}

func TestAFloodingConnectionIsClosed(t *testing.T) {
	_, srv := newHubWith(t, HubConfig{})
	sender := mustDialFrom(t, srv, "198.51.100.1", "role=sender")
	sender.SetReadLimit(1 << 20)
	link := recvRoom(t, sender)
	flood := mustDialFrom(t, srv, "203.0.113.5", "role=receiver&code="+link.Code)
	expect(t, recv(t, flood), "joined")
	expect(t, recv(t, sender), "peer-joined")

	// The sender reads nothing meanwhile, as a phone on a slow network might.
	big := json.RawMessage(`"` + strings.Repeat("x", 60_000) + `"`)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := 0; i < 400; i++ {
		b, _ := json.Marshal(envelope{Type: "signal", Data: big})
		if err := flood.Write(ctx, websocket.MessageText, b); err != nil {
			break
		}
	}
	if !waitClosed(flood, 5*time.Second) {
		t.Fatal("the flooding connection is still open")
	}
	// The one it flooded is still connected.
	sendJSON(t, sender, envelope{Type: "ping"})
	for {
		if got := recv(t, sender); got.Type == "pong" {
			break
		}
	}
}

func TestLobbyPingAndTag(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "198.51.100.30", "Quiet Otter")
	b := connectWith(t, srv, "198.51.100.30", map[string]any{"type": "hello", "name": "Red Owl", "device": "mobile", "tag": "0123456789abcdef"})
	peers := a.waitPeers(hasPeer(b.id, "network"))
	if peers[0].Tag != "0123456789abcdef" {
		t.Fatalf("tag %q", peers[0].Tag)
	}
	a.send(map[string]any{"type": "ping"})
	a.next("pong")
}

func TestPairingTakesPersianDigits(t *testing.T) {
	srv := newTestLobby(t)
	owner := connectDevice(t, srv, "198.51.100.1", "Owner")
	owner.send(map[string]any{"type": "pair-start"})
	code := owner.next("pair-code").Code
	persian := strings.Map(func(r rune) rune { return '۰' + (r - '0') }, code)
	joiner := connectDevice(t, srv, "192.0.2.1", "Joiner")
	joiner.send(map[string]any{"type": "pair-join", "code": persian})
	joiner.next("paired")
}

func TestWrongLobbyCodesAreLimitedPerSlash64(t *testing.T) {
	srv := newTestLobby(t) // MaxFailures: 3
	for i := 1; i <= 3; i++ {
		d := connectDevice(t, srv, "2001:db8:aa:bb::"+string(rune('0'+i)), "Guesser")
		d.send(map[string]any{"type": "room-join", "code": "ZZZZZ"})
		d.next("room-error")
	}
	d := connectDevice(t, srv, "2001:db8:aa:bb::9", "Guesser")
	d.send(map[string]any{"type": "room-join", "code": "ZZZZZ"})
	if reason := d.next("room-error").Reason; !strings.Contains(reason, "Too many") {
		t.Fatalf("a new address in the same /64 wasn't held back: %q", reason)
	}
}

// Someone with a block of IPv6 addresses has a /64 for every try: the /48
// around them runs out too, at four times a network's tries.
func TestWrongLobbyCodesAreLimitedPerSlash48(t *testing.T) {
	srv := newTestLobby(t) // MaxFailures: 3
	for i := range 12 {
		d := connectDevice(t, srv, fmt.Sprintf("2001:db8:aa:%x::1", i), "Guesser")
		d.send(map[string]any{"type": "pair-join", "code": "000000"})
		if reason := d.next("pair-error").Reason; strings.Contains(reason, "Too many") {
			t.Fatalf("try %d held back already", i+1)
		}
	}
	d := connectDevice(t, srv, "2001:db8:aa:ff::1", "Guesser")
	d.send(map[string]any{"type": "pair-join", "code": "000000"})
	if reason := d.next("pair-error").Reason; !strings.Contains(reason, "Too many") {
		t.Fatalf("a new /64 in the same /48 wasn't held back: %q", reason)
	}
	// Another /48 is another site.
	other := connectDevice(t, srv, "2001:db8:bb:1::1", "Neighbour")
	other.send(map[string]any{"type": "pair-join", "code": "000000"})
	if reason := other.next("pair-error").Reason; strings.Contains(reason, "Too many") {
		t.Fatalf("another /48 was held back: %q", reason)
	}
}

func TestFailuresAcrossTheServer(t *testing.T) {
	f := newFailures(3, 10*time.Minute)
	now := time.Now()
	// Wrong codes from many addresses at once, one each.
	for i := range 3*serverFailuresFactor - 1 {
		f.add(fmt.Sprintf("198.51.%d.%d", i/250, i%250), now)
	}
	if f.blocked("198.51.0.0", now) || f.blocked("203.0.113.5", now) {
		t.Fatal("held back before the server-wide limit")
	}
	f.add("198.51.99.1", now)
	// Now one that has guessed wrong waits; one that hasn't still gets its tries.
	if !f.blocked("198.51.0.0", now) {
		t.Fatal("a network that guessed wrong wasn't held back")
	}
	if f.blocked("203.0.113.5", now) {
		t.Fatal("a network with no wrong guesses was held back")
	}
	// The window ends for everyone.
	later := now.Add(11 * time.Minute)
	if f.blocked("198.51.0.0", later) {
		t.Fatal("still held back after the window")
	}
	f.sweep(later)
	if len(f.byNet) != 0 {
		t.Fatalf("%d windows left after the sweep", len(f.byNet))
	}
	if siteOf("2001:db8:aa:bb::/64") != "site:2001:db8:aa::/48" || siteOf("198.51.100.1") != "" || siteOf("lan") != "" {
		t.Fatal("siteOf")
	}
}

func TestRoomsAreCapped(t *testing.T) {
	srv := newTestLobby(t)
	host := connectDevice(t, srv, "198.51.100.1", "Host")
	host.send(map[string]any{"type": "room-create"})
	code := host.next("room").Code
	for i := 0; i < 19; i++ {
		d := connectDevice(t, srv, "192.0.2."+string(rune('0'+i%10))+string(rune('0'+i/10)), "Guest")
		d.send(map[string]any{"type": "room-join", "code": code})
		d.next("room")
	}
	last := connectDevice(t, srv, "203.0.113.77", "Late")
	last.send(map[string]any{"type": "room-join", "code": code})
	if reason := last.next("room-error").Reason; !strings.Contains(reason, "full") {
		t.Fatalf("21st member: %q", reason)
	}
}

func TestALobbyFloodIsClosed(t *testing.T) {
	srv := newTestLobby(t)
	d := connectDevice(t, srv, "198.51.100.1", "Chatty")
	for i := 0; i < 100; i++ {
		b, _ := json.Marshal(map[string]any{"type": "rename", "name": "Name " + string(rune('A'+i%26))})
		if err := d.ws.Write(context.Background(), websocket.MessageText, b); err != nil {
			break
		}
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, open := <-d.inbox:
			if !open {
				return
			}
		case <-deadline:
			t.Fatal("a device sending renames nonstop is still connected")
		}
	}
}

func TestAReceiverTakesItsPlaceBack(t *testing.T) {
	_, srv := newHubWith(t, HubConfig{})
	sender := mustDialFrom(t, srv, "198.51.100.1", "role=sender")
	link := recvRoom(t, sender)
	first := mustDialFrom(t, srv, "203.0.113.5", "role=receiver&code="+link.Code)
	joined := expect(t, recv(t, first), "joined")
	if joined.Token == "" {
		t.Fatal("no token to come back with")
	}
	expect(t, recv(t, sender), "peer-joined")

	// Its connection to the server drops in the middle of a transfer...
	first.CloseNow()
	expect(t, recv(t, sender), "peer-left")
	// ...and it comes back as the same recipient, without the sender being told.
	back := mustDialFrom(t, srv, "100.64.0.9", "role=receiver&code="+link.Code+"&peer="+joined.Peer+"&ptoken="+joined.Token)
	if got := expect(t, recv(t, back), "joined"); got.Peer != joined.Peer {
		t.Fatalf("came back as %q, want %q", got.Peer, joined.Peer)
	}
	sendJSON(t, sender, envelope{Type: "signal", To: joined.Peer, Data: json.RawMessage(`{"sdp":"restart"}`)})
	expect(t, recv(t, back), "signal")

	// A token for someone else's place gets a place of its own.
	other := mustDialFrom(t, srv, "203.0.113.6", "role=receiver&code="+link.Code+"&peer="+joined.Peer+"&ptoken=AAAAAAAAAAAAAAAAAAAAAA")
	if got := expect(t, recv(t, other), "joined"); got.Peer == joined.Peer {
		t.Fatal("took a place with a wrong token")
	}
	expect(t, recv(t, sender), "peer-joined")
}

func TestAReceiverComesBackAfterARestart(t *testing.T) {
	secret := []byte("same secret")
	_, first := newHubWith(t, HubConfig{LinkSecret: secret})
	sender := mustDialFrom(t, first, "198.51.100.1", "role=sender")
	link := recvRoom(t, sender)
	var joined envelope
	for i := 0; i < 3; i++ {
		joined = expect(t, recv(t, mustDialFrom(t, first, "203.0.113.5", "role=receiver&code="+link.Code)), "joined")
	}
	first.Close()

	_, second := newRestartedHub(t, HubConfig{LinkSecret: secret})
	back := mustDialFrom(t, second, "198.51.100.1", "role=sender&code="+link.Code+"&token="+link.Token)
	recvRoom(t, back)
	receiver := mustDialFrom(t, second, "203.0.113.5", "role=receiver&code="+link.Code+"&peer="+joined.Peer+"&ptoken="+joined.Token)
	expect(t, recv(t, receiver), "joined")
	// Someone new doesn't get an id that's taken.
	if got := expect(t, recv(t, mustDialFrom(t, second, "203.0.113.7", "role=receiver&code="+link.Code)), "joined"); got.Peer == joined.Peer {
		t.Fatalf("handed out %q twice", got.Peer)
	}
}

func TestADeviceKeepsItsIdWhenItReconnects(t *testing.T) {
	srv := newTestLobby(t)
	a := connectDevice(t, srv, "198.51.100.40", "Quiet Otter")
	welcome := a.welcome
	b := connectDevice(t, srv, "198.51.100.40", "Red Owl")
	b.waitPeers(hasPeer(a.id, "network"))

	// A's old connection hasn't noticed it's dead when the new one says hello.
	again := connectWith(t, srv, "198.51.100.40", map[string]any{
		"type": "hello", "name": "Quiet Otter", "device": "mobile", "id": a.id, "token": welcome.Token,
	})
	if again.id != a.id {
		t.Fatalf("came back as %q, want %q", again.id, a.id)
	}
	if !a.closed(5 * time.Second) {
		t.Fatal("the old connection is still open")
	}
	b.waitPeers(hasPeer(a.id, "network"))
	b.send(map[string]any{"type": "signal", "to": a.id, "data": map[string]any{"sid": "x"}})
	again.next("signal")

	// Someone else's id with a wrong token gets a new id.
	thief := connectWith(t, srv, "198.51.100.40", map[string]any{
		"type": "hello", "name": "Thief", "device": "mobile", "id": a.id, "token": "AAAAAAAAAAAAAAAAAAAAAA",
	})
	if thief.id == a.id {
		t.Fatal("took an id with a wrong token")
	}
}
