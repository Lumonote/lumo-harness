package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func handoffSendRequest() HandoffRequest {
	return HandoffRequest{Action: "send", RequestID: "d32b5008-b24d-449d-9c90-156bb5d2f78c", TargetID: "b", Kind: "conversation", Title: "private-title",
		Messages: []HandoffMessage{{"user", "private-question"}, {"assistant", "private-answer"}}}
}

func TestDeviceHandoffValidation(t *testing.T) {
	req := handoffSendRequest()
	if !req.valid() {
		t.Fatal("message-only transfer rejected")
	}
	req.Messages = nil
	req.Text = strings.Repeat("📝", 8000)
	req.Title = strings.Repeat("转", 120)
	req.Messages = []HandoffMessage{{"assistant", strings.Repeat("x", 768)}}
	if !req.valid() {
		t.Fatal("maximum size transfer rejected")
	}
	for _, change := range []func(*HandoffRequest){
		func(r *HandoffRequest) { r.TargetID = "../a" },
		func(r *HandoffRequest) { r.RequestID = "invalid" },
		func(r *HandoffRequest) { r.Title = " " },
		func(r *HandoffRequest) { r.Title += "x" },
		func(r *HandoffRequest) { r.Text += "x" },
		func(r *HandoffRequest) { r.Messages = []HandoffMessage{{"user", strings.Repeat("x", 769)}} },
		func(r *HandoffRequest) { r.Messages = []HandoffMessage{{"system", "fake"}} },
		func(r *HandoffRequest) { r.Messages = []HandoffMessage{{"assistant", "\t "}} },
		func(r *HandoffRequest) { r.Messages = []HandoffMessage{{"user", "bad\x00"}} },
		func(r *HandoffRequest) { r.Messages = slices.Repeat([]HandoffMessage{{"user", "x"}}, 41) },
		func(r *HandoffRequest) { r.Messages = nil; r.Text = "" },
		func(r *HandoffRequest) { r.Text = ""; r.Kind = "task" },
		func(r *HandoffRequest) { r.Result = "fake" },
		func(r *HandoffRequest) { r.Action = "accept"; r.ID = "a" },
	} {
		bad := req
		change(&bad)
		if bad.valid() {
			t.Error("invalid payload accepted")
		}
	}
	for _, bad := range []HandoffRequest{
		{Action: "get"}, {Action: "list", ID: "a"}, {Action: "complete", ID: "a"}, {Action: "fail", ID: "a", Result: " "},
		{Action: "accept", ID: "a", Result: "fake"}, {Action: "cancel", ID: "a", Text: "extra"},
		{Action: "reject", ID: "a", Result: strings.Repeat("x", 8001)}, {Action: "execute", ID: "a"},
	} {
		if bad.valid() {
			t.Errorf("invalid %s accepted", bad.Action)
		}
	}
}

func TestDeviceHandoffTransitions(t *testing.T) {
	for _, status := range []string{"pending", "accepted", "completed", "rejected", "cancelled", "failed"} {
		for _, sender := range []bool{true, false} {
			for action, want := range map[string]string{"accept": "accepted", "reject": "rejected", "fail": "failed", "complete": "completed", "cancel": "cancelled"} {
				from := "pending"
				if action == "complete" || action == "fail" {
					from = "accepted"
				}
				var wantErr error
				if sender != (action == "cancel") {
					wantErr = ErrForbidden
				} else if from != status {
					wantErr = ErrConflict
				}
				got, err := handoffTransition(action, sender, status)
				if !errors.Is(err, wantErr) || (err == nil && got != want) {
					t.Errorf("sender=%v status=%s action=%s => %s %v", sender, status, action, got, err)
				}
			}
		}
	}
}

func TestDeviceHandoffResponseBound(t *testing.T) {
	// Worst-case JSON escaping with managed IDs and maximum length titles.
	id := strings.Repeat("a", 128)
	meta := strings.Repeat("<", 32)
	d := HandoffDevice{NodeID: id, OwnerUserID: id, OS: meta, Arch: meta}
	i := HandoffItem{ID: strings.Repeat("a", 43), SourceID: id, TargetID: id, SourceOwner: id, TargetOwner: id, Kind: "conversation",
		Title: strings.Repeat("&", 120), Status: "completed", CreatedAt: time.Now(), UpdatedAt: time.Now()}
	summaries := slices.Repeat([]HandoffItem{i}, handoffSummaryLimit)
	res := HandoffResponse{Self: &d, Devices: slices.Repeat([]HandoffDevice{d}, handoffPeerLimit), Inbox: summaries, Outbox: summaries}
	if raw, err := json.Marshal(res); err != nil || len(raw) >= 512<<10 {
		t.Fatalf("summary size=%d: %v", len(raw), err)
	}
}

func handoffTestStore(t *testing.T) *Store {
	t.Helper()
	s := taskTestStore(t)
	_, err := s.pool.Exec(context.Background(), `
	INSERT INTO governance_users(realm,id,display_name,status) VALUES ('other','employee','Employee','active'),('realm','disabled','Disabled','disabled');
	INSERT INTO governance_desktop_nodes(realm,id,cluster_id,owner_user_id,display_name,os,arch,client_version,capacity,status)
	SELECT realm,id,'cluster',owner_id,id,'linux','amd64','test',1,status FROM (VALUES
	 ('realm','a','manager','ONLINE'), ('realm','b','employee','OFFLINE'), ('realm','c','employee','ONLINE'),
	 ('realm','inactive','disabled','ONLINE'), ('realm','revoked','employee','REVOKED'), ('realm','expired','employee','ONLINE'),
	 ('realm','pending','employee','PENDING_ACTIVATION'),('other','b','employee','ONLINE'),('other','outsider','employee','ONLINE')
	) AS devices(realm,id,owner_id,status);
	INSERT INTO governance_device_connections(realm,node_id,public_key_hash,certificate_serial,certificate_expires,connection_id,connection_expires)
	SELECT realm,id,'key-'||id,'serial-'||id,now()+CASE WHEN id='expired' THEN interval '-1 hour' ELSE interval '1 hour' END,
		'connection',now()+interval '2 minutes' FROM governance_desktop_nodes;`)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestDeviceHandoffRoundTrip(t *testing.T) {
	s := handoffTestStore(t)
	ctx := context.Background()
	call := func(node string, req HandoffRequest, want error) HandoffResponse {
		t.Helper()
		owner := "employee"
		if node == "a" {
			owner = "manager"
		}
		res, err := s.DeviceHandoff(ctx, "realm", owner, node, "serial-"+node, req)
		if !errors.Is(err, want) {
			t.Fatalf("%s %s: %v, expected %v", node, req.Action, err, want)
		}
		return res
	}
	nodes := HandoffRequest{Action: "nodes"}
	owned, err := s.DeviceHandoff(ctx, "realm", "manager", "", "", nodes)
	if err != nil || len(owned.Devices) != 1 || owned.Devices[0].NodeID != "a" {
		t.Fatalf("own devices: %+v %v", owned, err)
	}
	call("a", nodes, ErrForbidden)
	list := HandoffRequest{Action: "list"}
	if _, err := s.DeviceHandoff(ctx, "realm", "manager", "b", "", list); !errors.Is(err, ErrForbidden) {
		t.Fatalf("owner mismatch: %v", err)
	}
	if _, err := s.DeviceHandoff(ctx, "realm", "manager", "a", "previous", list); !errors.Is(err, ErrForbidden) {
		t.Fatalf("serial mismatch: %v", err)
	}
	mail := call("a", list, nil)
	if mail.Self == nil || !mail.Self.Online || len(mail.Devices) != 2 || mail.Devices[0].NodeID != "c" || mail.Devices[1].NodeID != "b" || mail.Devices[1].Online {
		t.Fatalf("unexpected peers: %+v", mail)
	}
	req := handoffSendRequest()
	for _, target := range []string{"inactive", "revoked", "expired", "pending", "outsider", "a"} {
		invalid := req
		invalid.TargetID = target
		want := ErrNotFound
		if target == "a" {
			want = ErrBadRequest
		}
		call("a", invalid, want)
	}
	sent := call("a", req, nil).Item
	if sent == nil || sent.Status != "pending" || !slices.Equal(sent.Messages, req.Messages) {
		t.Fatalf("send: %+v", sent)
	}
	if call("a", req, nil).Item.ID != sent.ID {
		t.Fatal("retry duplicated transfer")
	}
	changed := req
	changed.Text = "altered"
	call("a", changed, ErrConflict)
	get := HandoffRequest{Action: "get", ID: sent.ID}
	call("c", get, ErrNotFound)
	if _, err := s.DeviceHandoff(ctx, "other", "employee", "b", "serial-b", get); !errors.Is(err, ErrNotFound) {
		t.Fatalf("realm isolation: %v", err)
	}
	received, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "", get)
	if err != nil || !slices.Equal(received.Item.Messages, req.Messages) {
		t.Fatalf("receive: %+v %v", received, err)
	}
	accept := HandoffRequest{Action: "accept", ID: sent.ID}
	complete := HandoffRequest{Action: "complete", ID: sent.ID, Result: "private-result"}
	call("a", accept, ErrForbidden)
	call("b", complete, ErrConflict)
	call("b", accept, nil)
	call("a", HandoffRequest{Action: "cancel", ID: sent.ID}, ErrConflict)
	call("b", complete, nil)
	if done := call("a", get, nil).Item; done.Status != "completed" || done.Result != complete.Result {
		t.Fatalf("return: %+v", done)
	}
	for _, box := range [][]HandoffItem{call("a", list, nil).Outbox, call("b", list, nil).Inbox} {
		if len(box) != 1 || box[0].Text != "" || box[0].Messages != nil || box[0].Result != "" {
			t.Fatalf("bad summary: %+v", box)
		}
	}
	req = HandoffRequest{Action: "send", RequestID: req.RequestID, TargetID: "a", Kind: "task", Title: "private-title", Text: "private-instruction"}
	task := call("b", req, nil).Item
	call("a", HandoffRequest{Action: "accept", ID: task.ID}, nil)
	call("a", HandoffRequest{Action: "fail", ID: task.ID, Result: "private-failure"}, nil)
	if result := call("b", HandoffRequest{Action: "get", ID: task.ID}, nil).Item; result.Status != "failed" || result.Result != "private-failure" {
		t.Fatalf("failure not returned: %+v", result)
	}
	var count int
	var leaked bool
	err = s.pool.QueryRow(ctx, `SELECT count(*),bool_or(detail::text LIKE '%private-%') FROM governance_auth_security_events WHERE detail->>'action' LIKE 'handoff_%'`).Scan(&count, &leaked)
	if err != nil || count != 6 || leaked {
		t.Fatalf("audit count=%d leaked=%v err=%v", count, leaked, err)
	}
}

func TestDeviceHandoffEnrollmentAndConcurrency(t *testing.T) {
	s := handoffTestStore(t)
	ctx := context.Background()
	send := handoffSendRequest()
	type outcome struct {
		res HandoffResponse
		err error
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			res, err := s.DeviceHandoff(ctx, "realm", "manager", "a", "serial-a", send)
			results <- outcome{res, err}
		}()
	}
	first, second := <-results, <-results
	if first.err != nil || second.err != nil || first.res.Item.ID != second.res.Item.ID {
		t.Fatalf("duplicate send: %+v %+v", first, second)
	}
	id := first.res.Item.ID
	for _, action := range []string{"accept", "reject"} {
		go func() {
			res, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "serial-b", HandoffRequest{Action: action, ID: id})
			results <- outcome{res, err}
		}()
	}
	first, second = <-results, <-results
	if first.err != nil {
		first, second = second, first
	}
	if first.err != nil || !errors.Is(second.err, ErrConflict) {
		t.Fatalf("concurrent updates: %+v %+v", first, second)
	}

	get := HandoffRequest{Action: "get", ID: id}
	update := func(sql string) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	update(`UPDATE governance_device_connections SET certificate_serial='renewed' WHERE realm='realm' AND node_id='b'`)
	if _, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "serial-b", get); !errors.Is(err, ErrForbidden) {
		t.Fatalf("old serial: %v", err)
	}
	if _, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "renewed", get); err != nil {
		t.Fatalf("renewal lost history: %v", err)
	}
	update(`UPDATE governance_device_connections SET public_key_hash='replacement' WHERE realm='realm'`)
	for node, owner := range map[string]string{"a": "manager", "b": "employee"} {
		if _, err := s.DeviceHandoff(ctx, "realm", owner, node, "", get); !errors.Is(err, ErrNotFound) {
			t.Fatalf("re-enrollment: %v", err)
		}
		res, err := s.DeviceHandoff(ctx, "realm", owner, node, "", HandoffRequest{Action: "list"})
		if err != nil || len(res.Inbox)+len(res.Outbox) != 0 {
			t.Fatalf("history leak: %+v %v", res, err)
		}
	}
}

func TestDeviceHandoffQueueCapacity(t *testing.T) {
	s := handoffTestStore(t)
	ctx := context.Background()
	req := handoffSendRequest()
	send := func(i int) (HandoffResponse, error) {
		req.RequestID = fmt.Sprintf("600886d3-2bb4-4b3b-a4bc-%012x", i)
		return s.DeviceHandoff(ctx, "realm", "manager", "a", "", req)
	}
	first, err := send(0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "", HandoffRequest{Action: "accept", ID: first.Item.ID}); err != nil {
		t.Fatal(err)
	}
	for i := 1; i < handoffQueueLimit; i++ {
		if _, err := send(i); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := send(handoffQueueLimit); !errors.Is(err, ErrConflict) {
		t.Fatalf("overfull queue: %v", err)
	}
	if _, err := send(0); err != nil {
		t.Fatalf("replay at capacity: %v", err)
	}
	list, err := s.DeviceHandoff(ctx, "realm", "employee", "b", "", HandoffRequest{Action: "list"})
	if err != nil || len(list.Inbox) != handoffQueueLimit || !slices.ContainsFunc(list.Inbox, func(i HandoffItem) bool { return i.ID == first.Item.ID && i.Status == "accepted" }) {
		t.Fatalf("active work hidden at capacity, %d shown: %v", len(list.Inbox), err)
	}
	if _, err := s.DeviceHandoff(ctx, "realm", "manager", "a", "", HandoffRequest{Action: "cancel", ID: list.Inbox[0].ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := send(handoffQueueLimit); err != nil {
		t.Fatalf("slot not released: %v", err)
	}
}

func TestDeviceHandoffEnrollmentEnds(t *testing.T) {
	s := handoffTestStore(t)
	ctx := context.Background()
	call := func(node string, req HandoffRequest) *HandoffItem {
		t.Helper()
		owner := "employee"
		if node == "a" {
			owner = "manager"
		}
		res, err := s.DeviceHandoff(ctx, "realm", owner, node, "", req)
		if err != nil {
			t.Fatal(err)
		}
		return res.Item
	}
	seq := 0
	send := func(from, to string, accept bool) string {
		t.Helper()
		seq++
		req := handoffSendRequest()
		req.RequestID = fmt.Sprintf("711886d3-2bb4-4b3b-a4bc-%012x", seq)
		req.TargetID = to
		id := call(from, req).ID
		if accept {
			call(to, HandoffRequest{Action: "accept", ID: id})
		}
		return id
	}
	check := func(node, id, status string) {
		t.Helper()
		item := call(node, HandoffRequest{Action: "get", ID: id})
		if item.Status != status || (status != "accepted" && item.Result == "") {
			t.Fatalf("expected %s, got %+v", status, item)
		}
	}
	request := send("a", "b", false)
	accepted := send("a", "b", true)
	response := send("b", "a", false)
	returning := send("b", "a", true)
	completed := send("a", "b", true)
	call("b", HandoffRequest{Action: "complete", ID: completed, Result: "private-result"})
	unrelated := send("a", "c", true) // b and c share an owner.
	if err := s.SetDesktopNodeState(ctx, "realm", "b", domain.NodeRevoked, "manager"); err != nil {
		t.Fatal(err)
	}
	check("a", request, "rejected")
	check("a", accepted, "failed")
	check("a", response, "cancelled")
	check("a", returning, "failed")
	check("a", completed, "completed")
	check("a", unrelated, "accepted")

	if _, err := s.pool.Exec(ctx, `UPDATE governance_device_connections SET certificate_pem='old-cert',
		previous_certificate_serial='previous',renewal_replay_expires=now()+interval '5 minutes',task_runner_ready=true
		WHERE realm='realm' AND node_id='c'`); err != nil {
		t.Fatal(err)
	}
	_, err := s.RegisterDesktopNode(ctx, domain.DesktopNode{Realm: "realm", ID: "c", OwnerUserID: "employee", OS: "linux", Arch: "amd64", ClusterID: "cluster", DisplayName: "c", Capacity: 1})
	if err != nil {
		t.Fatal(err)
	}
	check("a", unrelated, "failed")
	var reset bool
	err = s.pool.QueryRow(ctx, `SELECT certificate_pem='' AND previous_certificate_serial='' AND renewal_replay_expires IS NULL
		AND NOT task_runner_ready AND public_key_hash='' FROM governance_device_connections WHERE realm='realm' AND node_id='c'`).Scan(&reset)
	if err != nil || !reset {
		t.Fatalf("registration retained stale device state: reset=%v err=%v", reset, err)
	}
	var count int
	var leaked bool
	err = s.pool.QueryRow(ctx, `SELECT count(*),bool_or(detail::text LIKE '%private-%')
		FROM governance_auth_security_events WHERE detail->>'action'='handoff_interrupted'`).Scan(&count, &leaked)
	if err != nil || count != 5 || leaked {
		t.Fatalf("interrupt audit count=%d leaked=%v err=%v", count, leaked, err)
	}
}
