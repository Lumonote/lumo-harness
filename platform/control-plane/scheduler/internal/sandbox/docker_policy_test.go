package sandbox

import (
	"errors"
	"strings"
	"testing"
)

const testNetworkID = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
const testNetwork = `{"Name":"trusted-zone","Id":"` + testNetworkID + `","Driver":"bridge","Scope":"local","Internal":true,"Labels":{"io.lumo.sandbox.network":"gpu-01"}}`

func TestDockerProfileChoices(t *testing.T) {
	for _, tc := range []struct{ isolation, want string }{
		{"", "custom"}, {"default", "custom"}, {"gvisor", "runsc"}, {"kata", "io.containerd.kata.v2"}, {"container", "runc"},
	} {
		t.Run(tc.want+"_"+tc.isolation, func(t *testing.T) {
			d, calls := fakeDocker(t, `case "$1" in
network) echo '`+testNetwork+`' ;;
image) echo `+testImageID+` ;;
run) echo `+testCID+` ;;
*) exit 125 ;;
esac`)
			d.Runtime = "custom"
			p := dockerProfile()
			p.Isolation, p.Workspace, p.Network = tc.isolation, "readonly", "trusted-zone"
			if err := d.Create(t.Context(), testContainer, p); err != nil {
				t.Fatal(err)
			}
			trace := calls()
			if !strings.Contains(trace, "network inspect --format "+networkFormat+" -- trusted-zone\n") ||
				!strings.Contains(trace, "--network="+testNetworkID+" ") ||
				!strings.Contains(trace, "--tmpfs=/work:ro,nosuid,nodev,noexec,mode=0555,uid=0,gid=0,size=128m ") ||
				!strings.Contains(trace, "--runtime="+tc.want+" ") || strings.Count(trace, "--runtime=") != 1 ||
				strings.Count(trace, "--network=") != 1 || strings.Count(trace, "--tmpfs=") != 1 {
				t.Fatal(trace)
			}
		})
	}
}

func TestDockerProfileRejectsUnsupportedControls(t *testing.T) {
	d, calls := fakeDocker(t, "exit 1")
	for _, name := range []string{"bridge", "default", "host", "container", "container:other", "docker_gwbridge", "ingress", "None", "--privileged", "a,b", "abc\n", "a/b", strings.Repeat("a", 64)} {
		p := dockerProfile()
		p.Network = name
		if err := d.Create(t.Context(), testContainer, p); !errors.Is(err, errDocker) {
			t.Errorf("accepted network %q", name)
		}
	}
	for _, change := range []func(*Profile){
		func(p *Profile) { p.Isolation = "runc" },
		func(p *Profile) { p.Workspace = "host" },
		func(p *Profile) { p.Network = "trusted-zone"; p.Warm = 1 },
	} {
		p := dockerProfile()
		change(&p)
		if err := d.Create(t.Context(), testContainer, p); !errors.Is(err, errDocker) {
			t.Fatal(p)
		}
	}
	if calls() != "" {
		t.Fatal(calls())
	}
}

func TestDockerNetworkMustMatchConfiguredTrustZone(t *testing.T) {
	for name, network := range map[string]string{
		"name":     strings.Replace(testNetwork, "trusted-zone", "other", 1),
		"id":       strings.Replace(testNetwork, testNetworkID, "other", 1),
		"driver":   strings.Replace(testNetwork, "bridge", "overlay", 1),
		"scope":    strings.Replace(testNetwork, "local", "swarm", 1),
		"external": strings.Replace(testNetwork, "true", "false", 1),
		"gateway":  strings.Replace(testNetwork, "gpu-01", "gpu-02", 1),
		"label":    strings.Replace(testNetwork, "io.lumo.sandbox.network", "other", 1),
		"default":  strings.Replace(testNetwork, "{", `{"Options":{"com.docker.network.bridge.default_bridge":"true"},`, 1),
		"invalid":  "bad json",
		"missing":  "",
	} {
		t.Run(name, func(t *testing.T) {
			d, calls := fakeDocker(t, "echo '"+network+"'")
			p := dockerProfile()
			p.Network = "trusted-zone"
			if err := d.Create(t.Context(), testContainer, p); !errors.Is(err, errDocker) ||
				calls() != "network inspect --format "+networkFormat+" -- trusted-zone\n" {
				t.Fatal(err, calls())
			}
		})
	}
}

func TestDockerNoFallbackOnUnavailableIsolation(t *testing.T) {
	d, calls := fakeDocker(t, `case "$1" in
image) echo `+testImageID+` ;;
run) exit 125 ;;
ps) exit 0 ;;
esac`)
	p := dockerProfile()
	p.Isolation, p.Workspace, p.Network = "kata", "scratch", "none"
	if err := d.Create(t.Context(), testContainer, p); !errors.Is(err, errDocker) {
		t.Fatal(err)
	}
	if strings.Count(calls(), "run --detach") != 1 || !strings.Contains(calls(), "--runtime=io.containerd.kata.v2 ") ||
		strings.Contains(calls(), "--runtime=runsc") || !strings.Contains(calls(), "--network=none ") {
		t.Fatal(calls())
	}
}

func TestDockerPauseAndResume(t *testing.T) {
	d, calls := fakeDocker(t, `echo "$2"`)
	if err := d.Pause(t.Context(), testContainer); err != nil {
		t.Fatal(err)
	}
	if err := d.Resume(t.Context(), testContainer); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"--all", "another-container", testContainer + "1"} {
		if d.Pause(t.Context(), name) == nil || d.Resume(t.Context(), name) == nil {
			t.Fatal(name)
		}
	}
	if calls() != "pause "+testContainer+"\nunpause "+testContainer+"\n" {
		t.Fatal(calls())
	}
	failing, _ := fakeDocker(t, `echo "daemon error" >&2; exit 1`)
	if !errors.Is(failing.Pause(t.Context(), testContainer), errDocker) || !errors.Is(failing.Resume(t.Context(), testContainer), errDocker) {
		t.Fatal("ignored daemon failure")
	}
}
func TestUnsupportedFreezePreservesVerifiedWorkspace(t *testing.T) {
	d, _ := fakeDocker(t, `if [ "$1" = "inspect" ]; then echo running; else exit 1; fi`)
	if d.Pause(t.Context(), testContainer) != ErrBusy {
		t.Fatal("failed pause lost known-running workspace")
	}
	if d.Resume(t.Context(), testContainer) != nil {
		t.Fatal("already resumed")
	}
}
