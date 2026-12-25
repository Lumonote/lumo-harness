package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"time"
)

// Re-evaluate on every heartbeat and immediately before accepting a command.
// A probe sends no execution payload; the runner closes an empty connection.
func taskRunnerAvailable(ctx context.Context, socket string) bool {
	if !filepath.IsAbs(socket) {
		return false
	}
	info, err := os.Lstat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0600 {
		return false
	}
	parent, err := os.Lstat(filepath.Dir(socket))
	if err != nil || !parent.IsDir() || parent.Mode().Perm()&0077 != 0 {
		return false
	}
	conn, err := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "unix", socket)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}
