package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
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
