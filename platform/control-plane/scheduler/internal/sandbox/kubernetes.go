package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Kubernetes runs a pool inside one dedicated namespace. An operator-supplied
// kubeconfig and context are mandatory. Never fall back to the host's current
// context or a service account inherited from the enclosing Pod.
type Kubernetes struct {
	Binary, Gateway, Namespace, Context, Kubeconfig string
}

const (
	kubeGatewayKey = "sandbox.lumo.dev/gateway"
	kubeManagedKey = "sandbox.lumo.dev/managed"
	kubePIDLabel   = "sandbox.lumo.node-restriction.kubernetes.io/pid-limit"
	kubeTokenProbe = "LUMO_SANDBOX_TOKEN_FORBIDDEN"
)

var (
	kubeDNS   = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	kubeLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9._-]{0,61}[a-zA-Z0-9])?$`)
	kubeImage = regexp.MustCompile(`^[a-z0-9][a-zA-Z0-9./:_-]*@sha256:[0-9a-f]{64}$`)
)

func (Kubernetes) Backend() string { return "kubernetes" }
func (k Kubernetes) configured() bool {
	return kubeDNS.MatchString(k.Namespace) && k.Namespace != "default" && !strings.HasPrefix(k.Namespace, "kube-") &&
		kubeLabel.MatchString(k.Gateway) && filepath.IsAbs(k.Kubeconfig) && strings.TrimSpace(k.Context) != "" &&
		!strings.ContainsAny(k.Context+k.Kubeconfig, "\x00\r\n")
}

func validNodeSelector(key, value string) bool {
	if key == "kubernetes.io/os" || key == kubePIDLabel || (value != "" && !kubeLabel.MatchString(value)) {
		return false
	}
	prefix, name, qualified := strings.Cut(key, "/")
	if !qualified {
		return kubeLabel.MatchString(key)
	}
	if !kubeLabel.MatchString(name) || len(prefix) > 253 {
		return false
	}
	for _, part := range strings.Split(prefix, ".") {
		if !kubeDNS.MatchString(part) {
			return false
		}
	}
	return true
}

func (k Kubernetes) ValidateProfile(p Profile) error {
	if !k.configured() || !validDockerProfile(p) || !kubeImage.MatchString(p.Image) || len(p.Image) > 512 ||
		(p.Network != "" && p.Network != "none") || slices.Contains(p.Actions, "pause") || slices.Contains(p.Actions, "resume") ||
		len(p.GPUDevices) != 0 || p.GPUs < 0 || (p.Language == "gpu") != (p.GPUs > 0) || len(p.NodeSelector) > 32 ||
		(p.Workspace == "readonly" && (p.Language == "browser" || p.projectWorkspace())) ||
		p.CPUs < 1 || p.Pids < 8 || p.MemoryMB < 32 || p.WorkMB < 1 || p.WorkMB >= p.MemoryMB {
		return ErrInvalid
	}
	for key, value := range p.NodeSelector {
		if !validNodeSelector(key, value) {
			return ErrInvalid
		}
	}
	return nil
}

// Never put submitted code or the gateway credentials on the command line.
// Kubectl uses a separate discovery cache for the selected gateway.
func (k Kubernetes) invoke(ctx context.Context, stdin string, stdout io.Writer, args ...string) (*dockerCapture, error) {
	diag := new(dockerCapture)
	if !k.configured() {
		return diag, ErrInvalid
	}
	binary := k.Binary
	if binary == "" {
		binary = "kubectl"
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return diag, ErrRuntime
	}
	home := filepath.Join(cache, "lumo-sandbox-kube", k.Namespace, k.Gateway)
	if err := os.MkdirAll(home, 0700); err != nil {
		return diag, ErrRuntime
	}
	prefix := []string{"--kubeconfig=" + k.Kubeconfig, "--context=" + k.Context, "--namespace=" + k.Namespace, "--cache-dir=" + filepath.Join(home, "discovery")}
	cmd := exec.CommandContext(ctx, binary, append(prefix, args...)...)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home, "KUBECTL_KUBERC=false"}
	cmd.Stdin = strings.NewReader(stdin)
	cmd.Stdout, cmd.Stderr = stdout, diag
	cmd.WaitDelay = time.Second
	err = cmd.Run()
	if ctx.Err() != nil {
		return diag, ctx.Err()
	}
	if err != nil {
		return diag, ErrRuntime
	}
	return diag, nil
}

func (k Kubernetes) control(ctx context.Context, stdin string, args ...string) (string, error) {
	var out dockerCapture
	diag, err := k.invoke(ctx, stdin, &out, args...)
	if err != nil {
		return "", err
	}
	if diag.buf.Len() != 0 || out.buf.Len() > dockerMaxOutput {
		return "", ErrRuntime
	}
	return strings.TrimSpace(out.buf.String()), nil
}

// NetworkPolicies are additive. Even one allow rule alongside default-deny
// would reopen the sandbox. Only cluster operators can mutate these objects.
func (k Kubernetes) checkIsolation(ctx context.Context) error {
	ns, err := k.control(ctx, "", "get", "namespace", k.Namespace, "-o", "json")
	if err != nil {
		return err
	}
	var namespace struct {
		Metadata struct{ Labels map[string]string }
	}
	if json.Unmarshal([]byte(ns), &namespace) != nil {
		return ErrRuntime
	}
	labels := namespace.Metadata.Labels
	if labels[kubeGatewayKey] != k.Gateway || labels[kubeManagedKey] != "true" || labels["pod-security.kubernetes.io/enforce"] != "restricted" {
		return errors.New("sandbox namespace lacks dedicated gateway and restricted admission labels")
	}
	raw, err := k.control(ctx, "", "get", "networkpolicies.networking.k8s.io", "-o", "json")
	if err != nil {
		return err
	}
	var policies struct {
		Items []struct {
			Spec struct {
				PodSelector     map[string]any
				PolicyTypes     []string
				Ingress, Egress []json.RawMessage
			}
		}
	}
	if json.Unmarshal([]byte(raw), &policies) != nil || len(policies.Items) != 1 {
		return errors.New("sandbox requires exactly one deny-all NetworkPolicy")
	}
	p := policies.Items[0].Spec
	if p.PodSelector == nil || len(p.PodSelector) != 0 || len(p.Ingress) != 0 || len(p.Egress) != 0 ||
		!slices.Contains(p.PolicyTypes, "Ingress") || !slices.Contains(p.PolicyTypes, "Egress") {
		return errors.New("sandbox NetworkPolicy must deny all ingress and egress")
	}
	return nil
}

func (k Kubernetes) Check(ctx context.Context) error {
	// This reads only the current transport settings, never --raw credentials.
	raw, err := k.control(ctx, "", "config", "view", "--minify", `-o=jsonpath={.clusters[0].cluster.server}{" "}{.clusters[0].cluster.insecure-skip-tls-verify}`)
	if err != nil {
		return err
	}
	server, insecure, _ := strings.Cut(raw, " ")
	u, err := url.Parse(server)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (insecure != "" && insecure != "false") {
		return errors.New("sandbox requires a verified HTTPS Kubernetes endpoint")
	}
	if err := k.checkIsolation(ctx); err != nil {
		return err
	}
	// Dry-run a prohibited Pod. A missing or audit-only admission binding
	// must not let the gateway start. No credentials or code are attached.
	probe := Profile{Image: "registry.invalid/probe@sha256:" + strings.Repeat("0", 64), CPUs: 1, MemoryMB: 128, WorkMB: 16, Pids: 64}
	body := k.pod("lumo-sb-"+strings.Repeat("0", 32), probe, true)
	diag, err := k.invoke(ctx, body, io.Discard, "create", "--dry-run=server", "-f", "-", "-o", "name")
	if !errors.Is(err, ErrRuntime) || !strings.Contains(diag.buf.String(), kubeTokenProbe) {
		return errors.New("sandbox admission policy did not block the service account token probe")
	}
	return nil
}

func (k Kubernetes) Create(ctx context.Context, id string, p Profile) error {
	if !dockerName.MatchString(id) || k.ValidateProfile(p) != nil {
		return ErrInvalid
	}
	if err := k.checkIsolation(ctx); err != nil {
		return err
	}
	name, err := k.control(ctx, k.pod(id, p, false), "create", "-f", "-", "-o", "name")
	if err != nil {
		return err
	}
	if name != "pod/"+id {
		return ErrRuntime
	}
	if _, err := k.control(ctx, "", "wait", "--for=condition=Ready", "--timeout=120s", name); err != nil {
		return err
	}
	// Native Pod volumes have no generic per-mount flag field. Validate
	// required runtime properties inside the trusted image before handout.
	switch p.Language {
	case "browser":
		_, err = k.RunTool(ctx, id, []string{"/bin/sh", "-c", kubeBrowserMountCheck}, "", 128)
	case "project":
		_, err = k.RunTool(ctx, id, []string{"/bin/sh", "-c", kubeProjectMountCheck}, "", 128)
	}
	return err
}

const kubeBrowserMountCheck = `test -w /tmp && test -w /work || exit 1
while read -r a b c d mount flags rest; do
  [ "$mount" = /tmp ] || continue
  case ",$flags," in *,nodev,*) ;; *) exit 1 ;; esac
  case ",$flags," in *,nosuid,*) exit 0 ;; *) exit 1 ;; esac
done < /proc/self/mountinfo
exit 1`

const kubeProjectMountCheck = `test -w /work || exit 1
while read -r a b c d mount flags rest; do
  [ "$mount" = /work ] || continue
  case ",$flags," in *,noexec,*) exit 1 ;; *) exit 0 ;; esac
done < /proc/self/mountinfo
exit 1`

func (k Kubernetes) Exec(ctx context.Context, id string, p Profile, code string) (Output, error) {
	command := interpreter(p.Language)
	if !dockerName.MatchString(id) || command == nil {
		return Output{}, ErrInvalid
	}
	args := []string{"exec", "-i", id, "-c", "sandbox", "--", "/bin/sh", "-c", dockerRunner, "lumo"}
	var out dockerCapture
	diag, err := k.invoke(ctx, code, &out, append(args, command...)...)
	if err != nil {
		return Output{}, err
	}
	return parseExecOutput(&out, diag)
}

// Only trusted adapters supply argv. Application data is exclusively stdin.
func (k Kubernetes) RunTool(ctx context.Context, id string, argv []string, stdin string, limit int) (string, error) {
	if !dockerName.MatchString(id) || len(argv) == 0 || argv[0] == "" || limit < 1 || limit > 8<<20 || len(stdin) > 8<<20 {
		return "", ErrInvalid
	}
	out := &dockerCapture{limit: limit}
	args := []string{"exec", "-i", id, "-c", "sandbox", "--"}
	diag, err := k.invoke(ctx, stdin, out, append(args, argv...)...)
	if err != nil {
		return "", err
	}
	if diag.buf.Len() != 0 || out.buf.Len() > limit {
		return "", ErrRuntime
	}
	return out.buf.String(), nil
}

func (k Kubernetes) ReadFile(ctx context.Context, id, name string) (string, error) {
	return runFile(ctx, k, id, name, "", false)
}

func (k Kubernetes) WriteFile(ctx context.Context, id, name, text string) error {
	_, err := runFile(ctx, k, id, name, text, true)
	return err
}

// Pod freezing cannot be requested portably through the Kubernetes API.
func (Kubernetes) Pause(context.Context, string) error  { return ErrDenied }
func (Kubernetes) Resume(context.Context, string) error { return ErrDenied }

func (k Kubernetes) Remove(ctx context.Context, id string) error {
	if !dockerName.MatchString(id) {
		return ErrInvalid
	}
	return k.removeOwned(ctx, "--field-selector=metadata.name="+id)
}

func (k Kubernetes) Cleanup(ctx context.Context) error {
	return k.removeOwned(ctx)
}

func (k Kubernetes) removeOwned(ctx context.Context, filters ...string) error {
	// Do not force-delete. A partitioned Pod may still be running; the
	// manager keeps the slot charged until Kubernetes confirms removal.
	args := []string{"delete", "pods", "--ignore-not-found=true", "--wait=true", "--grace-period=1",
		"--selector=" + kubeManagedKey + "=true," + kubeGatewayKey + "=" + k.Gateway}
	_, err := k.control(ctx, "", append(args, filters...)...)
	return err
}
