package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

const kubeCLIFixture = `case "$1 $2" in
"config view") echo 'https://api.invalid false' ;;
"get namespace") echo '{"metadata":{"labels":{"sandbox.lumo.dev/managed":"true","sandbox.lumo.dev/gateway":"cluster-a","pod-security.kubernetes.io/enforce":"restricted"}}}' ;;
"get networkpolicies.networking.k8s.io") echo '{"items":[{"spec":{"podSelector":{},"policyTypes":["Egress","Ingress"]}}]}' ;;
"create --dry-run=server") cat > "$dir/probe"; echo 'LUMO_SANDBOX_TOKEN_FORBIDDEN' >&2; exit 1 ;;
"create -f") cat > "$dir/pod"; echo pod/` + testContainer + ` ;;
"wait --for=condition=Ready") exit 0 ;;
"delete pods") exit 0 ;;
"exec -i") test "$3" = "` + testContainer + `"; test "$4 $5 $6" = "-c sandbox --"; shift 6
  case "$1" in
    /bin/sh) if [ "$#" -ge 4 ] && [ "$4" = lumo ]; then printf 'l:1: err|025!' >&2; cat; fi ;;
    cat) cat ;;
    diagnostics) echo 'private' >&2 ;;
    block) exec sleep 10 ;;
    python3) printf 'ok:' ;;
    *) exit 1 ;;
  esac ;;
*) exit 2 ;;
esac`

func kubeFixture(t *testing.T, script string) (Kubernetes, func(string) string) {
	t.Helper()
	if goruntime.GOOS == "windows" {
		t.Skip("Linux gateway")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CACHE_HOME", dir)
	t.Setenv("LUMO_SANDBOX_TOKEN", "do-not-forward")
	t.Setenv("KUBECONFIG", "/ignored")
	k := Kubernetes{Gateway: "cluster-a", Namespace: "lumo-sandboxes", Context: "isolated", Kubeconfig: "/trusted/config", Binary: filepath.Join(dir, "kubectl test")}
	body := `#!/bin/sh
set -eu
dir=${0%/*}
test -z "${LUMO_SANDBOX_TOKEN:-}"
test -z "${KUBECONFIG:-}"
test "$1 $2 $3" = "--kubeconfig=/trusted/config --context=isolated --namespace=lumo-sandboxes"
test "$4" = "--cache-dir=$HOME/discovery"
shift 4
printf '%s\n' "$*" >> "$dir/calls"
` + script
	if err := os.WriteFile(k.Binary, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	return k, func(name string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		return string(b)
	}
}

func kubeProfile() Profile {
	p := dockerProfile()
	p.Image = "registry.invalid/runner@" + testImageID
	return p
}

func TestKubernetesLifecycle(t *testing.T) {
	k, read := kubeFixture(t, kubeCLIFixture)
	if err := k.Check(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(read("probe"), `"automountServiceAccountToken":true`) {
		t.Fatal("missing admission probe")
	}
	p := kubeProfile()
	if err := k.Create(t.Context(), testContainer, p); err != nil {
		t.Fatal(err)
	}
	manifest := read("pod")
	for _, field := range []string{
		`"name":"` + testContainer + `"`, `"namespace":"lumo-sandboxes"`, `"sandbox.lumo.dev/gateway":"cluster-a"`,
		`"automountServiceAccountToken":false`, `"serviceAccountName":"lumo-sandbox-worker"`, `"enableServiceLinks":false`,
		`"allowPrivilegeEscalation":false`, `"readOnlyRootFilesystem":true`, `"drop":["ALL"]`, `"runAsUser":10001`,
		`"runAsNonRoot":true`, `"seccompProfile":{"type":"RuntimeDefault"}`, `"activeDeadlineSeconds":86400`,
		`"medium":"Memory"`, `"sizeLimit":"128Mi"`, `"ephemeral-storage":"64Mi"`, `"cpu":"2"`, `"memory":"512Mi"`,
		`"` + kubePIDLabel + `":"32"`, `"restartPolicy":"Never"`, `"exec sleep 86400"`,
	} {
		if !strings.Contains(manifest, field) {
			t.Fatal(field, manifest)
		}
	}
	code := "test '$HOME' 不应出现在命令行"
	out, err := k.Exec(t.Context(), testContainer, p, code)
	if err != nil || out.ExitCode != 25 || out.Stderr != "err" || out.Stdout != code {
		t.Fatal(out, err)
	}
	if err := k.Remove(t.Context(), testContainer); err != nil {
		t.Fatal(err)
	}
	if err := k.Cleanup(t.Context()); err != nil {
		t.Fatal(err)
	}
	trace := read("calls")
	if strings.Contains(trace, code) || strings.Contains(trace, "--force") || strings.Contains(trace, "--all") {
		t.Fatal(trace)
	}
	selector := "--selector=sandbox.lumo.dev/managed=true,sandbox.lumo.dev/gateway=cluster-a"
	for _, cmd := range []string{
		"create --dry-run=server -f - -o name", "create -f - -o name",
		"wait --for=condition=Ready --timeout=120s pod/" + testContainer,
		"exec -i " + testContainer + " -c sandbox -- /bin/sh -c ",
		selector + " --field-selector=metadata.name=" + testContainer + "\n", selector + "\n",
	} {
		if !strings.Contains(trace, cmd) {
			t.Fatal(trace)
		}
	}
}

func TestKubernetesRefusesWeakCluster(t *testing.T) {
	for old, replacement := range map[string]string{
		"https://api.invalid false":              "http://api.invalid false",
		"api.invalid false":                      "api.invalid true",
		"restricted":                             "baseline",
		`"sandbox.lumo.dev/gateway":"cluster-a"`: `"sandbox.lumo.dev/gateway":"cluster-b"`,
		`"podSelector":{}`:                       `"podSelector":{"matchLabels":{"a":"b"}}`,
		`"Egress","Ingress"`:                     `"Ingress"`,
		`"policyTypes"`:                          `"egress":[{}],"policyTypes"`,
		`"items":[`:                              `"items":[{},`,
		"LUMO_SANDBOX_TOKEN_FORBIDDEN":           "unauthorized",
		"exit 1 ;;\n\"create -f\"":               "exit 0 ;;\n\"create -f\"",
	} {
		if !strings.Contains(kubeCLIFixture, old) {
			t.Fatalf("bad fixture %s", old)
		}
		k, _ := kubeFixture(t, strings.Replace(kubeCLIFixture, old, replacement, 1))
		if err := k.Check(t.Context()); err == nil {
			t.Errorf("accepted weak policy %s", replacement)
		}
	}
}

func TestKubernetesRejectsUnsafeSelectors(t *testing.T) {
	k, read := kubeFixture(t, kubeCLIFixture)
	for _, change := range []func(*Profile){
		func(p *Profile) { p.Image = "registry.invalid/latest" },
		func(p *Profile) { p.Network = "bridge" },
		func(p *Profile) { p.Actions = []string{"pause"} },
		func(p *Profile) { p.Actions = []string{"resume"} },
		func(p *Profile) { p.GPUDevices = []string{"0"} },
		func(p *Profile) { p.Language = "gpu" },
		func(p *Profile) { p.Language = "project"; p.Workspace = "readonly" },
		func(p *Profile) { p.NodeSelector = map[string]string{kubePIDLabel: "1024"} },
		func(p *Profile) { p.NodeSelector = map[string]string{"kubernetes.io/os": "windows"} },
		func(p *Profile) { p.NodeSelector = map[string]string{"../x": "host"} },
		func(p *Profile) { p.NodeSelector = map[string]string{"label": "a,env=b"} },
	} {
		p := kubeProfile()
		change(&p)
		if err := k.Create(t.Context(), testContainer, p); !errors.Is(err, ErrInvalid) {
			t.Fatal(p, err)
		}
	}
	for _, bad := range []string{"default", "kube-system", "*", "", "zone/test"} {
		other := k
		other.Namespace = bad
		if other.Cleanup(t.Context()) == nil {
			t.Fatal(bad)
		}
	}
	if k.Remove(t.Context(), "--all") == nil || k.Pause(t.Context(), testContainer) == nil || k.Resume(t.Context(), testContainer) == nil ||
		read("calls") != "" {
		t.Fatal(read("calls"))
	}
}

func TestKubernetesRuntimeClassAndGPU(t *testing.T) {
	k, read := kubeFixture(t, kubeCLIFixture)
	p := kubeProfile()
	p.Language, p.GPUs, p.NodeSelector = "gpu", 2, map[string]string{"pool.example.org/model": "a100"}
	for isolation, want := range map[string]string{"container": "runc", "gvisor": "gvisor", "kata": "kata", "default": ""} {
		p.Isolation = isolation
		if err := k.Create(t.Context(), testContainer, p); err != nil {
			t.Fatal(err)
		}
		var pod struct {
			Spec struct {
				RuntimeClassName string
				NodeSelector     map[string]string
				Containers       []struct {
					VolumeMounts []struct{ ReadOnly bool }
					Resources    struct{ Requests, Limits map[string]string }
				}
			}
		}
		if err := json.Unmarshal([]byte(read("pod")), &pod); err != nil {
			t.Fatal(err)
		}
		container := pod.Spec.Containers[0]
		if pod.Spec.RuntimeClassName != want || pod.Spec.NodeSelector["pool.example.org/model"] != "a100" ||
			container.Resources.Requests["nvidia.com/gpu"] != "2" || container.Resources.Limits["nvidia.com/gpu"] != "2" ||
			container.VolumeMounts[0].ReadOnly {
			t.Fatal(read("pod"))
		}
	}
	p = kubeProfile()
	p.Workspace = "readonly"
	if err := k.Create(t.Context(), testContainer, p); err != nil || !strings.Contains(read("pod"), `"readOnly":true`) {
		t.Fatal(err, read("pod"))
	}
}

func TestKubernetesMountChecks(t *testing.T) {
	for _, lang := range []string{"browser", "project"} {
		k, read := kubeFixture(t, kubeCLIFixture)
		p := kubeProfile()
		p.Language = lang
		if err := k.Create(t.Context(), testContainer, p); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(read("calls"), "/proc/self/mountinfo") ||
			(lang == "browser" && !strings.Contains(read("pod"), `"sizeLimit":"256Mi"`)) {
			t.Fatal(read("calls"), read("pod"))
		}
		for _, bad := range []string{"wait --for=condition=Ready", "exec -i"} {
			d, _ := kubeFixture(t, strings.Replace(kubeCLIFixture, `"`+bad+`")`, `"`+bad+`") exit 2; `, 1))
			if err := d.Create(t.Context(), testContainer, p); err == nil {
				t.Fatal(lang, bad)
			}
		}
	}
}

func TestKubernetesTools(t *testing.T) {
	k, read := kubeFixture(t, kubeCLIFixture)
	payload := strings.Repeat("p", 128<<10)
	got, err := k.RunTool(t.Context(), testContainer, []string{"cat"}, payload, len(payload))
	if err != nil || got != payload || strings.Contains(read("calls"), payload) {
		t.Fatal(err, len(got))
	}
	for _, cmd := range []string{"cat", "diagnostics"} {
		if _, err := k.RunTool(t.Context(), testContainer, []string{cmd}, payload, 64); !errors.Is(err, ErrRuntime) {
			t.Fatal(cmd, err)
		}
	}
	if err := k.WriteFile(t.Context(), testContainer, "x", "file data"); err != nil {
		t.Fatal(err)
	}
	if err := k.WriteFile(t.Context(), testContainer, "../x", "file data"); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := k.ReadFile(t.Context(), testContainer, "x"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := k.RunTool(ctx, testContainer, []string{"block"}, "", 128); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}
