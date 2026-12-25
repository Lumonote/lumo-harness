package server

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAutomationInboxCursorRejectsAmbiguousScope(t *testing.T) {
	for _, query := range []string{"realm=other", "user=other", "cursor=a&cursor=b", "cursor=%00", "cursor=" + strings.Repeat("a", 257)} {
		if _, err := automationInboxCursor(httptest.NewRequest("GET", "/?"+query, nil)); err == nil {
			t.Fatalf("accepted %s", query)
		}
	}
	for _, cursor := range []string{"", "schedule-a"} {
		got, err := automationInboxCursor(httptest.NewRequest("GET", "/?cursor="+cursor, nil))
		if err != nil || got != cursor {
			t.Fatalf("cursor %q: %q %v", cursor, got, err)
		}
	}
}
