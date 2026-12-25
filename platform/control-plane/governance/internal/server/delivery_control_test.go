package server

import (
	"testing"
	"time"
)

func TestDeliveryWindowBackoffRecoveryAndOperatorLimit(t *testing.T) {
	now := time.Unix(12345, 0)
	w := newDeliveryWindow(6)
	if w.current != 4 || newDeliveryWindow(0).maximum != 4 || newDeliveryWindow(2).current != 2 {
		t.Fatal("invalid initial delivery budget")
	}
	for range 10 {
		w.observe(true, false, now)
	}
	if w.current != 4 {
		t.Fatal("idle successes expanded the delivery window")
	}
	for range 4 {
		w.observe(true, true, now)
	}
	if w.current != 5 {
		t.Fatal("saturated window did not expand", w)
	}
	for range 4 {
		w.observe(false, true, now)
	}
	if w.current != 2 {
		t.Fatal("concurrent failures must halve once", w)
	}
	for range 10 {
		w.observe(true, true, now.Add(4*time.Second))
	}
	if w.current != 2 {
		t.Fatal("growth during cooldown")
	}
	for range 10 {
		now = now.Add(time.Second)
		w.observe(false, true, now)
	}
	if w.current != 1 {
		t.Fatal("minimum delivery window must be one", w)
	}
	for range 100 {
		w.observe(true, true, now.Add(6*time.Second))
	}
	if w.current != 6 {
		t.Fatal("window did not recover to operator maximum", w)
	}
}
