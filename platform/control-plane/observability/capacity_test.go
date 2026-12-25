package observability

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestScheduledAnswerClaims(t *testing.T) {
	secret := strings.Repeat("x", 32)
	for _, mode := range []string{"", "off"} {
		if policy, err := NewCapacityPolicy(mode, secret, "token"); err != nil || policy != (CapacityPolicy{}) {
			t.Fatal("disabled policy still signs requests", err)
		}
	}
	for _, args := range [][3]string{{"auto", "too-short", "token"}, {"unknown", secret, "token"}, {"auto", secret, secret}, {"shadow", secret, ""}, {"auto", strings.Repeat(" ", 32), "token"}} {
		if _, err := NewCapacityPolicy(args[0], args[1], args[2]); err == nil {
			t.Fatal("bad capacity config accepted")
		}
	}
	auto, err := NewCapacityPolicy("auto", secret, "token")
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", FlowAnswerPath, nil)
	body := []byte("exact")
	identity := Identity{Realm: "r1", UserID: "u1", DeptID: "d1", ProjectID: "p1", Roles: []string{"editor"}}
	if err := auto.SignFlowAnswer(r, body, identity, "flow-trigger-1", strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	if claim, err := auto.VerifyFlowAnswer(r, body); err != nil || claim.Identity.ProjectID != "p1" {
		t.Fatal(err)
	}
	if _, err = auto.VerifyFlowAnswer(r, []byte("not exact")); err == nil {
		t.Fatal("mutated request")
	}
	r.Header.Set("X-Lumo-Flow-Signature", "bad")
	if _, err = auto.VerifyFlowAnswer(r, body); err == nil {
		t.Fatal("invalid signature")
	}
	resume := httptest.NewRequest("POST", FlowAnswerResumePath, nil)
	ticket := strings.Repeat("1", 32)
	if err = auto.SignAnswerAttempt(resume, body, identity, "flow-trigger-1", strings.Repeat("a", 64), ticket); err != nil {
		t.Fatal(err)
	}
	if c, err := auto.VerifyFlowAnswer(resume, body); err != nil || c.Receipt != ticket {
		t.Fatal("recovery not bound to receipt", err)
	}
	resume.URL.Path = FlowAnswerPath
	if _, err = auto.VerifyFlowAnswer(resume, body); err == nil {
		t.Fatal("resume accepted as fresh dispatch")
	}
	resume.URL.Path = FlowAnswerResumePath
	if err = auto.SignFlowAnswer(resume, body, identity, "flow-trigger-1", strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	if _, err = auto.VerifyFlowAnswer(resume, body); err == nil {
		t.Fatal("missing receipt accepted")
	}
	shadow, _ := NewCapacityPolicy("shadow", secret, "token")
	if err = shadow.SignAnswerAttempt(resume, body, identity, "flow-trigger-1", strings.Repeat("a", 64), ticket); err == nil {
		t.Fatal("shadow mode issued recovery authorization")
	}
}
