package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/registry/internal/artifactruntime"
	"github.com/lumo-harness/platform/registry/internal/bundle"
	"github.com/lumo-harness/platform/registry/internal/objstore"
	"github.com/lumo-harness/platform/registry/internal/plan"
	"github.com/lumo-harness/platform/registry/internal/provisioner"
)

func TestInstalledComponentRunsSameContractThroughController(t *testing.T) {
	script := []byte("#!/bin/sh\nprintf '%s' '{\"output\":true}'\n")
	payload, _, err := bundle.Create(bundle.Header{SchemaVersion: bundle.SchemaVersion, Bundle: "typed-demo", Version: "1.0.0"}, nil, []bundle.Entry{{Path: "bin/run", Encoding: "utf8", SHA256: objstore.Digest(script), Data: string(script)}})
	if err != nil {
		t.Fatal(err)
	}
	payloadDigest := objstore.Digest(payload)
	raw := []byte(fmt.Sprintf(`{"apiVersion":"lumo.artifact/v1","kind":"Component","name":"typed-demo","version":"1.0.0","publisher":"acme","scopes":["data:read"],"payload_digest":"%s","runtime":{"type":"process","entrypoint":"bin/run","protocol":"stdio-json"},"contract":{"version":"lumo.io/v1","operations":{"lookup":{"inputSchema":{"type":"string"},"outputSchema":{"type":"boolean"},"effect":"read","retry":"same_identity","scopes":["data:read"],"examples":[{"input":"item-1","output":true}]}}}}`, payloadDigest))
	digest := objstore.Digest(raw)
	installer := provisioner.New("http://registry", t.TempDir())
	installer.Client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/v1/plan":
			return response(200, `{"root":"typed-demo@1.0.0","items":[{"name":"typed-demo","version":"1.0.0","digest":"`+digest+`"}]}`), nil
		case "/v1/blobs/" + digest:
			return response(200, string(raw)), nil
		case "/v1/blobs/" + payloadDigest:
			return response(200, string(payload)), nil
		}
		return response(404, `{}`), nil
	})}
	if _, err = installer.Install(context.Background(), "typed-demo", "1.0.0", plan.Shape{}); err != nil {
		t.Fatal(err)
	}
	controller := &runtimeController{installer: installer, supervisor: artifactruntime.NewSupervisor(time.Second)}
	handler := controller.routes()
	request := func(action, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("POST", "/v1/runtimes/typed-demo/1.0.0/"+action, strings.NewReader(body)))
		return w
	}
	if w := request("invoke", `{"operation":"lookup","input":12}`); w.Code != 400 || !strings.Contains(w.Body.String(), "input_contract_invalid") {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, action := range []string{"invoke", "test-connection"} {
		if w := request(action, `{"operation":"lookup","input":"item-1"}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"output":true`) {
			t.Fatal(action, w.Code, w.Body.String())
		}
	}
	if w := request("start", `{}`); w.Code != 409 {
		t.Fatal("stdio protocol launched as background service", w.Code)
	}
}
