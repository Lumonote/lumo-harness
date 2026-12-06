package server

import (
	"testing"
	"time"
)

func TestSchedulePreviewUsesExecutionTimezoneAndStopBoundary(t *testing.T) {
	now := time.Date(2026, 12, 6, 23, 0, 0, 0, time.UTC)
	got, err := previewSchedule(schedulePreviewRequest{Spec: "CRON_TZ=Asia/Shanghai 0 9 * * 1", StopDate: "2026-12-07"}, now, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Next) != 1 || got.Next[0].UTC().Format(time.RFC3339) != "2026-12-07T01:00:00Z" {
		t.Fatalf("unexpected next fires: %+v", got)
	}
	if got.StopAt == nil || got.StopAt.UTC().Format(time.RFC3339) != "2026-12-07T16:00:00Z" {
		t.Fatalf("unexpected cutoff: %+v", got)
	}
}

func TestSchedulePreviewDSTStopDateUsesLocalMidnight(t *testing.T) {
	now := time.Date(2026, 3, 7, 23, 0, 0, 0, time.UTC)
	got, err := previewSchedule(schedulePreviewRequest{Spec: "CRON_TZ=America/New_York 30 2 * * *", StopDate: "2026-03-08"}, now, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Next) != 0 {
		t.Fatalf("nonexistent spring-forward local time fired: %+v", got.Next)
	}
	if got.StopAt == nil || got.StopAt.UTC().Format(time.RFC3339) != "2026-03-09T04:00:00Z" {
		t.Fatalf("stop should be DST midnight, got %v", got.StopAt)
	}
}

func TestSchedulePreviewRejectsInvalidInputs(t *testing.T) {
	for _, req := range []schedulePreviewRequest{{Spec: "CRON_TZ=bad/zone 0 9 * * *"}, {Spec: "70 25 * * *"}, {Spec: "0 9 * * *", StopDate: "2026-02-30"}} {
		if _, err := previewSchedule(req, time.Now(), time.UTC); err == nil {
			t.Fatalf("accepted %+v", req)
		}
	}
	got, err := previewSchedule(schedulePreviewRequest{Spec: "0 9 * * *", StopDate: "2020-01-01"}, time.Now(), time.UTC)
	if err != nil || len(got.Next) != 0 {
		t.Fatalf("past cutoff must have no next run: %+v %v", got, err)
	}
}
