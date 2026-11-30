package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func newTestHub(t *testing.T) (*Hub, *httptest.Server) {
	t.Helper()
	hub := NewHub(HubConfig{CodeLength: 4, MaxRoomsPerNet: 3}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	hub.started = time.Now().Add(-time.Hour) // long running: unknown codes are gone
	srv := httptest.NewServer(hub)
	t.Cleanup(srv.Close)
	return hub, srv
}

func dial(t *testing.T, srv *httptest.Server, query string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?" + query
	c, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", query, err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return c
}

func recv(t *testing.T, c *websocket.Conn) envelope {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var e envelope
	if err := json.Unmarshal(data, &e); err != nil {
		t.Fatalf("decode %q: %v", data, err)
	}
	return e
}

func sendJSON(t *testing.T, c *websocket.Conn, v any) {
	t.Helper()
	b, _ := json.Marshal(v)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func expect(t *testing.T, got envelope, typ string) envelope {
	t.Helper()
	if got.Type != typ {
		t.Fatalf("got message %+v, want type %q", got, typ)
	}
	return got
}

func TestSignalingRoundTrip(t *testing.T) {
	_, srv := newTestHub(t)

	sender := dial(t, srv, "role=sender")
	code := expect(t, recv(t, sender), "room").Code
	if len(code) != 4 || strings.ContainsAny(code, "01ilo") {
		t.Fatalf("unexpected code %q", code)
	}

	receiver := dial(t, srv, "role=receiver&code="+strings.ToUpper(code))
	peer := expect(t, recv(t, receiver), "joined").Peer
	if got := expect(t, recv(t, sender), "peer-joined").Peer; got != peer {
		t.Fatalf("sender saw peer %q, receiver is %q", got, peer)
	}

	sendJSON(t, sender, map[string]any{"type": "signal", "to": peer, "data": map[string]string{"sdp": "offer"}})
	if got := expect(t, recv(t, receiver), "signal"); string(got.Data) != `{"sdp":"offer"}` {
		t.Fatalf("receiver got %s", got.Data)
	}

	sendJSON(t, receiver, map[string]any{"type": "signal", "data": map[string]string{"sdp": "answer"}})
	got := expect(t, recv(t, sender), "signal")
	if got.From != peer || string(got.Data) != `{"sdp":"answer"}` {
		t.Fatalf("sender got %+v", got)
	}

	receiver.Close(websocket.StatusNormalClosure, "")
	if got := expect(t, recv(t, sender), "peer-left").Peer; got != peer {
		t.Fatalf("peer-left for %q, want %q", got, peer)
	}
}

func TestLinkDiesWithSender(t *testing.T) {
	hub, srv := newTestHub(t)

	sender := dial(t, srv, "role=sender")
	code := expect(t, recv(t, sender), "room").Code
	receiver := dial(t, srv, "role=receiver&code="+code)
	expect(t, recv(t, receiver), "joined")
	expect(t, recv(t, sender), "peer-joined")

	sender.Close(websocket.StatusNormalClosure, "tab closed")
	expect(t, recv(t, receiver), "sender-left")

	deadline := time.Now().Add(2 * time.Second)
	for {
		if rooms, _ := hub.Stats(); rooms == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("room still open after sender left")
		}
		time.Sleep(10 * time.Millisecond)
	}

	late := dial(t, srv, "role=receiver&code="+code)
	expect(t, recv(t, late), "gone")

	hub.mu.Lock()
	_, tombstoned := hub.tombstones[code]
	hub.mu.Unlock()
	if !tombstoned {
		t.Fatal("closed code was not tombstoned, it could be handed to a new sender")
	}
}

func TestUnknownCodeIsGone(t *testing.T) {
	_, srv := newTestHub(t)
	c := dial(t, srv, "role=receiver&code=zzzz")
	expect(t, recv(t, c), "gone")
}

func TestPerIPLimit(t *testing.T) {
	_, srv := newTestHub(t)
	for i := 0; i < 3; i++ {
		expect(t, recv(t, dial(t, srv, "role=sender")), "room")
	}
	expect(t, recv(t, dial(t, srv, "role=sender")), "error")
}

func TestSignalsOnlyReachTheirPeer(t *testing.T) {
	_, srv := newTestHub(t)
	sender := dial(t, srv, "role=sender")
	code := expect(t, recv(t, sender), "room").Code

	a := dial(t, srv, "role=receiver&code="+code)
	peerA := expect(t, recv(t, a), "joined").Peer
	expect(t, recv(t, sender), "peer-joined")
	b := dial(t, srv, "role=receiver&code="+code)
	expect(t, recv(t, b), "joined")
	expect(t, recv(t, sender), "peer-joined")

	sendJSON(t, sender, map[string]any{"type": "signal", "to": peerA, "data": map[string]string{"n": "for-a"}})
	if got := expect(t, recv(t, a), "signal"); string(got.Data) != `{"n":"for-a"}` {
		t.Fatalf("a got %s", got.Data)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, data, err := b.Read(ctx); err == nil {
		t.Fatalf("peer b received someone else's signal: %s", data)
	}
}

// goodbye posts a sender's goodbye, as its page does with sendBeacon when it goes away.
func goodbye(t *testing.T, hub *Hub, code, token string) int {
	t.Helper()
	form := url.Values{"code": {code}, "token": {token}}
	r := httptest.NewRequest(http.MethodPost, "/api/link/end", strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	hub.EndLink(rec, r)
	return rec.Code
}

func TestGoodbyeEndsTheLink(t *testing.T) {
	_, srv := newTestHub(t)
	hub := srv.Config.Handler.(*Hub)
	sender := dial(t, srv, "role=sender")
	room := expect(t, recv(t, sender), "room")
	receiver := dial(t, srv, "role=receiver&code="+room.Code)
	expect(t, recv(t, receiver), "joined")
	expect(t, recv(t, sender), "peer-joined")

	// Only with the link's own token.
	other := hub.newToken("zzzz")
	for _, token := range []string{"", "nonsense", other, room.Token + "x"} {
		if got := goodbye(t, hub, room.Code, token); got != http.StatusForbidden {
			t.Fatalf("goodbye with token %q: %d", token, got)
		}
	}
	if rooms, _ := hub.Stats(); rooms != 1 {
		t.Fatal("a wrong token ended the link")
	}

	// The sender's socket is still open (its page is going away): the link
	// ends now, without waiting for it.
	if got := goodbye(t, hub, strings.ToUpper(room.Code), room.Token); got != http.StatusNoContent {
		t.Fatalf("goodbye: %d", got)
	}
	expect(t, recv(t, receiver), "sender-left")
	late := dial(t, srv, "role=receiver&code="+room.Code)
	expect(t, recv(t, late), "gone")
	// Said again (on the socket and in the beacon both), it's still over.
	if got := goodbye(t, hub, room.Code, room.Token); got != http.StatusNoContent {
		t.Fatalf("second goodbye: %d", got)
	}
	// And the sender can't take it back.
	back := dial(t, srv, "role=sender&code="+room.Code+"&token="+room.Token)
	expect(t, recv(t, back), "gone")
}

func TestGoodbyeAfterARestart(t *testing.T) {
	secret := []byte("the same secret for both")
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	before := NewHub(HubConfig{CodeLength: 4, LinkSecret: secret}, logger)
	code := "k9x4"
	token := before.newToken(code)

	// A server that has just started doesn't know the link yet; whoever opens
	// it waits for its sender. Once the sender's page says goodbye, it's gone.
	after := NewHub(HubConfig{CodeLength: 4, LinkSecret: secret}, logger)
	srv := httptest.NewServer(after)
	t.Cleanup(srv.Close)
	if got := goodbye(t, after, code, token); got != http.StatusNoContent {
		t.Fatalf("goodbye: %d", got)
	}
	receiver := dial(t, srv, "role=receiver&code="+code)
	expect(t, recv(t, receiver), "gone")
}

func TestGoodbyeGuessesAreLimited(t *testing.T) {
	hub := NewHub(HubConfig{CodeLength: 4, MaxFailures: 5}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	for i := 0; i < 5; i++ {
		if got := goodbye(t, hub, "k9x4", "guess"); got != http.StatusForbidden {
			t.Fatalf("guess %d: %d", i, got)
		}
	}
	if got := goodbye(t, hub, "k9x4", hub.newToken("k9x4")); got != http.StatusTooManyRequests {
		t.Fatalf("after too many guesses: %d", got)
	}
}
