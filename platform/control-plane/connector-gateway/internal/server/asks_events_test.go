package server_test

import (
	"bufio"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/connector-gateway/internal/asks"
	"github.com/lumo-harness/platform/connector-gateway/internal/server"
)

func TestAskSSEPublishesStableIDsForActualEvents(t *testing.T) {
	broker := asks.NewBroker()
	ts := httptest.NewServer(server.New(server.Options{Auth: testAuth{}, AskEvents: broker}).Routes())
	defer ts.Close()
	req, _ := http.NewRequest("GET", ts.URL+"/asks/events", nil)
	for k, v := range idHeaders() {
		req.Header.Set(k, v)
	}
	client := &http.Client{Timeout: 3 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.StatusCode)
	}
	ask := asks.Ask{ID: "connector:stable", Realm: "r1", RequesterUserID: idHeaders()["X-Lumo-User"], Status: "pending", SourceStatus: "pending"}
	broker.Publish("ask.created", ask)
	broker.Publish("ask.created", ask)
	scanner := bufio.NewScanner(res.Body)
	ids := []string{}
	var frameID, eventType string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "id: ") {
			frameID = strings.TrimPrefix(line, "id: ")
		}
		if strings.HasPrefix(line, "event: ") {
			eventType = strings.TrimPrefix(line, "event: ")
		}
		if strings.HasPrefix(line, "data: ") {
			var ev asks.Event
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev); err != nil {
				t.Fatal(err)
			}
			if len(frameID) != 64 || ev.ID != frameID || eventType != "ask.created" || ev.Ask.ID != ask.ID {
				t.Fatalf("invalid SSE frame: %s %s %+v", frameID, eventType, ev)
			}
			ids = append(ids, frameID)
			if len(ids) == 2 {
				break
			}
		}
	}
	if len(ids) != 2 || ids[0] != ids[1] {
		t.Fatalf("missing or unstable frame IDs: %v %v", ids, scanner.Err())
	}
}
