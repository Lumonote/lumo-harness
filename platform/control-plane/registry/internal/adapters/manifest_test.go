package adapters

import "testing"

func TestManifestValidation(t *testing.T) {
	r := Registration{Realm: "team", NodeID: "node-a", Manifest: Manifest{ID: "custom", Version: "1", Protocol: "acp", ACPVersions: []int{1}, Capabilities: map[string]bool{"webSearch": true}}}
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
	r.Manifest.Capabilities["untrusted"] = true
	if r.Validate() == nil {
		t.Fatal("unknown capability accepted")
	}
	delete(r.Manifest.Capabilities, "untrusted")
	r.Realm = "../team"
	if r.Validate() == nil {
		t.Fatal("invalid scope accepted")
	}
	r.Realm = "team"
	r.Manifest.RateLimits = map[string]int{"concurrentSessions": -1}
	if r.Validate() == nil {
		t.Fatal("negative rate accepted")
	}
}
