// netsim stands between browsers and a TURN server and makes the path
// behave like a real one: a delay each way, random loss, and a line of a
// given speed with a router queue that drops what doesn't fit. All clients
// share one up line (client to server) and one down line (server to client),
// like two phones behind one home connection, whichever server they use.
//
// Used by web/e2e/relay-bench.mjs; it's not part of the app.
//
//	go run tools/netsim/main.go -listen 192.0.2.2:3479 -upstream 192.0.2.2:3478 \
//	  -delay 25ms -loss 0.001 -up 43 -down 33 -queue 100ms
package main

import (
	"flag"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type packet struct {
	data []byte
	at   time.Time
	send func([]byte)
}

// line is one direction of the path.
type line struct {
	name  string
	delay time.Duration
	loss  float64
	rate  float64       // bytes per second; 0 means no limit
	queue time.Duration // longest wait in the router queue before a packet is dropped

	mu   sync.Mutex
	free time.Time // when the line has sent everything queued so far
	out  chan packet

	packets, lost, dropped atomic.Uint64
}

func newLine(name string, delay time.Duration, loss, mbit float64, queue time.Duration) *line {
	l := &line{name: name, delay: delay, loss: loss, rate: mbit * 1e6 / 8, queue: queue, out: make(chan packet, 1<<16)}
	go l.run()
	return l
}

func (l *line) push(b []byte, send func([]byte)) {
	l.packets.Add(1)
	if l.loss > 0 && rand.Float64() < l.loss {
		l.lost.Add(1)
		return
	}
	now := time.Now()
	l.mu.Lock()
	start := now
	if l.free.After(now) {
		start = l.free
	}
	if l.rate > 0 {
		if start.Sub(now) > l.queue {
			l.mu.Unlock()
			l.dropped.Add(1)
			return
		}
		l.free = start.Add(time.Duration(float64(len(b)) / l.rate * float64(time.Second)))
	} else {
		l.free = now
	}
	at := l.free.Add(l.delay)
	l.mu.Unlock()
	c := make([]byte, len(b))
	copy(c, b)
	l.out <- packet{c, at, send}
}

// run sends packets when they're due. They're due in the order they came,
// since the delay is the same for all and the line sends one at a time.
func (l *line) run() {
	for p := range l.out {
		if d := time.Until(p.at); d > 0 {
			time.Sleep(d)
		}
		p.send(p.data)
	}
}

func (l *line) String() string {
	return fmt.Sprintf("%s: %d packets, %d lost at random, %d dropped by the queue", l.name, l.packets.Load(), l.lost.Load(), l.dropped.Load())
}

func main() {
	listen := flag.String("listen", "", "addresses the browsers use as TURN servers, comma-separated")
	upstream := flag.String("upstream", "", "the real TURN servers, in the same order")
	delay := flag.Duration("delay", 0, "delay each way between a browser and the TURN server")
	loss := flag.Float64("loss", 0, "chance of losing each packet, each way (0.001 is 0.1%)")
	up := flag.Float64("up", 0, "speed of the up line in Mbit/s (0: no limit)")
	down := flag.Float64("down", 0, "speed of the down line in Mbit/s (0: no limit)")
	queue := flag.Duration("queue", 100*time.Millisecond, "router queue, as the longest wait in it")
	flag.Parse()

	fronts := strings.Split(*listen, ",")
	backs := strings.Split(*upstream, ",")
	if len(fronts) != len(backs) {
		log.Fatal("-listen and -upstream need as many addresses each")
	}

	upLine := newLine("up", *delay, *loss, *up, *queue)
	downLine := newLine("down", *delay, *loss, *down, *queue)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-stop
		fmt.Fprintln(os.Stderr, upLine)
		fmt.Fprintln(os.Stderr, downLine)
		os.Exit(0)
	}()

	for i := range fronts {
		go serve(fronts[i], backs[i], upLine, downLine)
	}
	select {}
}

// serve forwards one address to one server, over the shared lines.
func serve(listen, upstream string, upLine, downLine *line) {
	laddr, err := net.ResolveUDPAddr("udp4", listen)
	if err != nil {
		log.Fatal(err)
	}
	raddr, err := net.ResolveUDPAddr("udp4", upstream)
	if err != nil {
		log.Fatal(err)
	}
	front, err := net.ListenUDP("udp4", laddr)
	if err != nil {
		log.Fatal(err)
	}
	_ = front.SetReadBuffer(8 << 20)
	_ = front.SetWriteBuffer(8 << 20)

	// One socket to the TURN server for each browser address, so the server
	// sees each browser as its own client.
	clients := map[string]*net.UDPConn{}
	buf := make([]byte, 65536)
	for {
		n, from, err := front.ReadFromUDP(buf)
		if err != nil {
			log.Fatal(err)
		}
		key := from.String()
		back, ok := clients[key]
		if !ok {
			back, err = net.DialUDP("udp4", nil, raddr)
			if err != nil {
				log.Print(err)
				continue
			}
			_ = back.SetReadBuffer(8 << 20)
			_ = back.SetWriteBuffer(8 << 20)
			clients[key] = back
			client := from
			go func() {
				b := make([]byte, 65536)
				for {
					m, err := back.Read(b)
					if err != nil {
						return
					}
					downLine.push(b[:m], func(p []byte) { _, _ = front.WriteToUDP(p, client) })
				}
			}()
		}
		conn := back
		upLine.push(buf[:n], func(p []byte) { _, _ = conn.Write(p) })
	}
}
