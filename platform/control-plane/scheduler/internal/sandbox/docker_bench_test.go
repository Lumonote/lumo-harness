package sandbox

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"
)

// Opt in only on a disposable local Linux Docker daemon. Use -benchtime=5x
// or more. The cold measurement includes creation and disposal. The resident
// measurement includes only a warm exec, verifying private /work continuity.
func BenchmarkDockerSandbox(b *testing.B) {
	image := os.Getenv("LUMO_SANDBOX_BENCH_IMAGE")
	if image == "" || !strings.HasPrefix(os.Getenv("DOCKER_HOST"), "unix:///") {
		b.Skip("set LUMO_SANDBOX_BENCH_IMAGE and DOCKER_HOST for a dedicated test engine")
	}
	for _, mode := range []string{"temporary", "resident"} {
		b.Run(mode, func(b *testing.B) {
			var nonce [16]byte
			if _, err := rand.Read(nonce[:]); err != nil {
				b.Fatal(err)
			}
			suffix := hex.EncodeToString(nonce[:])
			id := "lumo-sb-" + suffix
			d := Docker{Gateway: "bench-" + suffix, Runtime: os.Getenv("LUMO_SANDBOX_BENCH_RUNTIME")}
			profile := dockerProfile()
			profile.Image = image
			b.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				if err := d.Remove(ctx, id); err != nil {
					b.Errorf("cleanup: %v", err)
				}
			})
			create := func() {
				ctx, cancel := context.WithTimeout(b.Context(), 15*time.Second)
				defer cancel()
				if err := d.Create(ctx, id, profile); err != nil {
					b.Fatalf("create: %v", err)
				}
			}
			run := func(expected string) {
				ctx, cancel := context.WithTimeout(b.Context(), 15*time.Second)
				defer cancel()
				result, err := d.Exec(ctx, id, profile, `set -e
[ "$PWD" = /work ]
if [ -e marker ]; then printf warm; else printf cold; fi
printf ok > marker`)
				if err != nil || result.ExitCode != 0 || result.Stdout != expected || result.Stderr != "" {
					b.Fatalf("expected %s workspace, got exit %d, err %v", expected, result.ExitCode, err)
				}
			}
			if mode == "resident" {
				create()
				run("cold")
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if mode == "resident" {
					run("warm")
					continue
				}
				create()
				run("cold")
				ctx, cancel := context.WithTimeout(b.Context(), 15*time.Second)
				err := d.Remove(ctx, id)
				cancel()
				if err != nil {
					b.Fatalf("remove: %v", err)
				}
			}
		})
	}
}
