package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestTaskRunnerReadinessRequiresPrivateReachableSocket(t *testing.T) {
	ctx := context.Background()
	// Keep Unix socket paths short on both macOS and Linux.
	dir, err := os.MkdirTemp("/tmp", "lumo-runner-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(dir, "runner.sock")
	for _, path := range []string{"", "relative.sock", socket} {
		if taskRunnerAvailable(ctx, path) {
			t.Fatalf("missing socket is ready: %q", path)
		}
	}
	if err := os.WriteFile(socket, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if taskRunnerAvailable(ctx, socket) {
		t.Fatal("regular file is a runner")
	}
	if err := os.Remove(socket); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := os.Chmod(socket, 0600); err != nil {
		t.Fatal(err)
	}
	if !taskRunnerAvailable(ctx, socket) {
		t.Fatal("private live socket not ready")
	}
	probe, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	buf := make([]byte, 1)
	if n, err := probe.Read(buf); n != 0 || err == nil {
		t.Fatal("readiness probe sent an execution payload or left the connection open")
	}
	if err := os.Chmod(socket, 0666); err != nil {
		t.Fatal(err)
	}
	if taskRunnerAvailable(ctx, socket) {
		t.Fatal("public socket accepted")
	}
	if err := os.Chmod(socket, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if taskRunnerAvailable(ctx, socket) {
		t.Fatal("public parent accepted")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.sock")
	if err := os.Symlink(socket, link); err != nil {
		t.Fatal(err)
	}
	if taskRunnerAvailable(ctx, link) {
		t.Fatal("symlink accepted")
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if taskRunnerAvailable(ctx, socket) {
		t.Fatal("closed socket stayed ready")
	}
}
