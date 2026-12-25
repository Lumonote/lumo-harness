package server

import (
	"testing"
	"time"
)

func TestAutomationWriteTimezoneAndPolicy(t *testing.T) {
	for _, spec := range []string{"0 9 * * *", "CRON_TZ=Asia/Shanghai 0 9 * * 1", "TZ=Europe/Paris 0 9 * * 1-5"} {
		if !(automationWrite{TriggerKind: "cron", TriggerSpec: spec, FlowRef: "flow", NotificationPolicy: "attention"}).valid() {
			t.Fatalf("rejected %s", spec)
		}
	}
	for _, spec := range []string{"CRON_TZ=bad/zone 0 9 * * *", "TZ= 0 9 * * *", "invalid"} {
		if (automationWrite{TriggerKind: "cron", TriggerSpec: spec, FlowRef: "flow"}).valid() {
			t.Fatalf("accepted %s", spec)
		}
	}
	zero := time.Time{}
	if (automationWrite{TriggerKind: "event", TriggerSpec: "task.done", FlowRef: "flow", StopAt: &zero}).valid() {
		t.Fatal("accepted zero stop")
	}
	if (automationWrite{TriggerKind: "event", TriggerSpec: "task.done", FlowRef: "flow", NotificationPolicy: "email-anyone"}).valid() {
		t.Fatal("accepted unsupported notification")
	}
}
