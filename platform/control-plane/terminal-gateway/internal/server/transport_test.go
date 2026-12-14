package server

import (
	"context"
	"net"
	"net/http"
	"testing"
)

// Exercise net/http (including Hijack) over full-duplex in-process connections.
// No background service or available TCP port is required.
type testGateway struct {
	incoming chan net.Conn
	closed   chan struct{}
	client   *http.Client
}

func (g *testGateway) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func (g *testGateway) Close() error   { close(g.closed); return nil }
func (g *testGateway) Accept() (net.Conn, error) {
	select {
	case c := <-g.incoming:
		return c, nil
	case <-g.closed:
		return nil, net.ErrClosed
	}
}
func (g *testGateway) dial() (net.Conn, error) {
	client, server := net.Pipe()
	select {
	case g.incoming <- server:
		return client, nil
	case <-g.closed:
		client.Close()
		server.Close()
		return nil, net.ErrClosed
	}
}
func startTestGateway(t *testing.T, ctx context.Context, h http.Handler) *testGateway {
	t.Helper()
	g := &testGateway{incoming: make(chan net.Conn), closed: make(chan struct{})}
	g.client = &http.Client{Transport: &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return g.dial() }}}
	server := &http.Server{Handler: h, BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() { _ = server.Serve(g) }()
	t.Cleanup(func() { g.client.CloseIdleConnections(); server.Close() })
	return g
}
