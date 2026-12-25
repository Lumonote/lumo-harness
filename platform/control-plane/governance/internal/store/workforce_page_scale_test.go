//go:build workforce_scale

package store

import (
	"context"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"
)

// Run only against a disposable test database. Measure both pages, including
// the first cold request, without charging data preparation to the reader.
func TestLocalWorkforcePair(t *testing.T) {
	if os.Getenv("LUMO_TEST_PG_DSN") == "" {
		t.Fatal("workforce_scale requires a disposable LUMO_TEST_PG_DSN")
	}
	for _, n := range []int{10_000, 100_000, 1_000_000} {
		t.Run(strconv.Itoa(n), func(t *testing.T) {
			ctx := context.Background()
			s := seedWorkforcePageFixture(t, n)
			var size int64
			if err := s.pool.QueryRow(ctx, "SELECT pg_database_size(current_database())").Scan(&size); err != nil {
				t.Fatal(err)
			}
			t.Logf("SEEDED tasks=%d db_bytes=%d", n, size)
			const pairs = 20
			var times [2][pairs]time.Duration
			for i := range pairs {
				q := WorkforceQuery{Realm: "realm", UserID: "manager", Scope: "all", Admin: true, Limit: 50}
				for pg := range times {
					start := time.Now()
					page, err := s.ReadWorkforcePage(ctx, q)
					times[pg][i] = time.Since(start)
					if err != nil {
						t.Fatal(err)
					}
					if page.SummaryScope != "filtered_scope" || page.Summary.Total != n || page.ByWorkerKind["agent"].AtRisk != n/10 {
						t.Fatalf("pair %d page %d: invalid summary %+v %+v", i+1, pg+1, page.Summary, page.ByWorkerKind)
					}
					if len(page.Items) != q.Limit || page.NextCursor == "" || page.NextCursor == q.Cursor {
						t.Fatalf("pair %d page %d: incorrect size or cursor", i+1, pg+1)
					}
					// The seed is strictly ordered by creation time. Exact IDs
					// catch duplicates, gaps and changes to the page boundary.
					for j, item := range page.Items {
						want := "t" + strconv.Itoa(pg*q.Limit+j+1)
						if item.Task.ID != want {
							t.Fatalf("pair %d page %d: got %q, want %q", i+1, pg+1, item.Task.ID, want)
						}
					}
					q.Cursor = page.NextCursor
				}
				t.Logf("PAIR n=%d i=%d first_ns=%d next_ns=%d count=%d", n, i+1, times[0][i], times[1][i], 2*q.Limit)
			}
			for pg, samples := range times {
				slices.Sort(samples[:])
				// Nearest rank over twenty observations.
				t.Logf("tasks=%d page=%d p50=%s p95=%s p99=%s", n, pg+1, samples[9], samples[18], samples[19])
			}
		})
	}
}
