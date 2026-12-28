// Command sandbox-gateway runs one isolated pool on a dedicated Docker host or Kubernetes namespace.
// No scheduler, DSH, or governance process needs access to the Docker socket.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/lumo-harness/platform/scheduler/internal/sandbox"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	configPath := flag.String("config", "", "pool JSON file (otherwise read LUMO_SANDBOX_CONFIG)")
	check := flag.Bool("check-config", false, "validate pool and profile policies without starting Docker or opening a port")
	flag.Parse()
	if err := run(log, *configPath, *check); err != nil {
		log.Error("sandbox.gateway", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger, path string, check bool) error {
	var input io.Reader = strings.NewReader(os.Getenv("LUMO_SANDBOX_CONFIG"))
	if path != "" {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
		input = file
	}
	var cfg sandbox.Config
	decoder := json.NewDecoder(input)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&cfg) != nil || decoder.Decode(&struct{}{}) != io.EOF {
		return errors.New("invalid sandbox configuration")
	}
	gateway := os.Getenv("LUMO_SANDBOX_GATEWAY")
	var engine sandbox.Engine
	switch os.Getenv("LUMO_SANDBOX_BACKEND") {
	case "", "docker":
		engine = sandbox.Docker{Gateway: gateway, BrowserSeccomp: os.Getenv("LUMO_SANDBOX_BROWSER_SECCOMP"), Runtime: os.Getenv("LUMO_SANDBOX_RUNTIME")}
	case "kubernetes":
		engine = sandbox.Kubernetes{Gateway: gateway, Namespace: os.Getenv("LUMO_SANDBOX_NAMESPACE"), Context: os.Getenv("LUMO_SANDBOX_KUBE_CONTEXT"), Kubeconfig: os.Getenv("LUMO_SANDBOX_KUBECONFIG")}
	default:
		return errors.New("unknown LUMO_SANDBOX_BACKEND")
	}
	manager, err := sandbox.New(engine, cfg, log)
	if err != nil {
		return err
	}
	if check {
		log.Info("sandbox.config.valid", "profiles", len(cfg.Profiles), "capacity", cfg.Capacity)
		return nil
	}
	token := os.Getenv("LUMO_SANDBOX_TOKEN")
	if !regexp.MustCompile("^[!-~]{32,}$").MatchString(token) {
		return errors.New("set a dedicated LUMO_SANDBOX_TOKEN")
	}
	if gateway == "" {
		return errors.New("set a unique LUMO_SANDBOX_GATEWAY")
	}
	addr := os.Getenv("LUMO_SANDBOX_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8691"
	}
	cert, key := os.Getenv("LUMO_SANDBOX_TLS_CERT"), os.Getenv("LUMO_SANDBOX_TLS_KEY")
	host, _, err := net.SplitHostPort(addr)
	if err != nil || (cert == "") != (key == "") || (cert == "" && !net.ParseIP(host).IsLoopback()) {
		return errors.New("provide TLS certificate and key or listen on an explicit loopback IP")
	}
	server := &http.Server{Handler: sandbox.Handler(manager, token, log), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 750 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13}}
	// Bind before cleanup: a duplicate service on this endpoint must not reap its predecessor.
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	if cert != "" {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return errors.New("invalid sandbox TLS certificate or key")
		}
		server.TLSConfig.Certificates = []tls.Certificate{pair}
		listener = tls.NewListener(listener, server.TLSConfig)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	probe, cancelProbe := context.WithTimeout(ctx, 30*time.Second)
	err = engine.Check(probe)
	cancelProbe()
	if err != nil {
		return err
	}
	cleanup := func() error {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		if err := engine.Cleanup(cleanupCtx); err != nil {
			return fmt.Errorf("cannot reconcile dedicated sandbox pool: %w", err)
		}
		log.Info("sandbox.reconciled", "gateway", gateway)
		return nil
	}
	if err := cleanup(); err != nil {
		return err
	}
	var wg sync.WaitGroup
	maintain := func(period time.Duration, work func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tick := time.NewTicker(period)
			defer tick.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
					work()
				}
			}
		}()
	}
	maintain(5*time.Second, manager.Reap)
	if cfg.SnapshotDir != "" {
		maintain(time.Minute, func() { manager.ReapSnapshots(ctx) })
	}
	maintain(2*time.Second, func() { manager.Replenish(ctx) })
	log.Info("sandbox.ready", "gateway", gateway, "listen", listener.Addr().String(), "capacity", cfg.Capacity)
	exit := make(chan error, 1)
	go func() { exit <- server.Serve(listener) }()
	select {
	case <-ctx.Done():
	case err = <-exit:
		stop()
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 750*time.Second)
	defer cancel()
	if closeErr := server.Shutdown(shutdown); closeErr != nil {
		return closeErr
	}
	wg.Wait()
	return errors.Join(err, cleanup())
}
