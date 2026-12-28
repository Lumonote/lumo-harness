package sandbox

import (
	"encoding/json"
	"maps"
	"strconv"
)

type kubeObject map[string]any

// Kubelet enforces the PID ceiling on each dedicated node pool. The
// administrator, never the kubelet, attests it using a protected label.
func (k Kubernetes) pod(id string, p Profile, tokenProbe bool) string {
	selector := map[string]string{"kubernetes.io/os": "linux", kubePIDLabel: strconv.Itoa(p.Pids)}
	maps.Copy(selector, p.NodeSelector)
	limits := map[string]string{
		"cpu": strconv.Itoa(p.CPUs), "memory": strconv.Itoa(p.MemoryMB) + "Mi",
		"ephemeral-storage": "64Mi",
	}
	env := []kubeObject{{"name": "HOME", "value": "/work"}, {"name": "TMPDIR", "value": "/work"}}
	if p.GPUs > 0 {
		limits["nvidia.com/gpu"] = strconv.Itoa(p.GPUs)
		env = append(env, kubeObject{"name": "NVIDIA_DRIVER_CAPABILITIES", "value": "compute,utility"})
	}
	volumes := []kubeObject{{"name": "work", "emptyDir": kubeObject{"medium": "Memory", "sizeLimit": strconv.Itoa(p.WorkMB) + "Mi"}}}
	mounts := []kubeObject{{"name": "work", "mountPath": "/work", "readOnly": p.Workspace == "readonly"}}
	if p.Language == "browser" {
		volumes = append(volumes, kubeObject{"name": "tmp", "emptyDir": kubeObject{"medium": "Memory", "sizeLimit": "256Mi"}})
		mounts = append(mounts, kubeObject{"name": "tmp", "mountPath": "/tmp"})
		env[1]["value"] = "/tmp"
	}
	container := kubeObject{
		"name": "sandbox", "image": p.Image, "imagePullPolicy": "IfNotPresent",
		"command": []string{"/bin/sh"}, "args": []string{"-c", "exec sleep 86400"},
		"workingDir": "/work", "env": env, "volumeMounts": mounts,
		"securityContext": kubeObject{
			"allowPrivilegeEscalation": false, "readOnlyRootFilesystem": true, "privileged": false,
			"capabilities": kubeObject{"drop": []string{"ALL"}},
		},
		"resources": kubeObject{"limits": limits, "requests": limits},
	}
	spec := kubeObject{
		"os": kubeObject{"name": "linux"}, "nodeSelector": selector, "restartPolicy": "Never",
		"activeDeadlineSeconds": 86400, "terminationGracePeriodSeconds": 1,
		"serviceAccountName": "lumo-sandbox-worker", "automountServiceAccountToken": tokenProbe,
		"enableServiceLinks": false, "dnsPolicy": "None", "dnsConfig": kubeObject{"nameservers": []string{"127.0.0.1"}},
		"securityContext": kubeObject{
			"runAsNonRoot": true, "runAsUser": 10001, "runAsGroup": 10001, "fsGroup": 10001,
			"seccompProfile": kubeObject{"type": "RuntimeDefault"},
		},
		"volumes": volumes, "containers": []kubeObject{container},
	}
	switch p.Isolation {
	case "container":
		spec["runtimeClassName"] = "runc"
	case "gvisor", "kata":
		spec["runtimeClassName"] = p.Isolation
	}
	body, _ := json.Marshal(kubeObject{
		"apiVersion": "v1", "kind": "Pod", "spec": spec,
		"metadata": kubeObject{"namespace": k.Namespace, "name": id,
			"labels": map[string]string{kubeManagedKey: "true", kubeGatewayKey: k.Gateway}},
	})
	return string(body)
}
