{{- define "lumo-platform.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- define "lumo-platform.labels" -}}
app.kubernetes.io/name: {{ include "lumo-platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
{{- /*
Return the base64 value to store under a generated Secret key, reusing whatever
is already live in the cluster.

Why the lookup is mandatory rather than a nicety: `randAlphaNum` alone is
evaluated on every render, so a plain `helm upgrade` would mint a new bearer
token and every workload that already holds the old one would start failing
authentication. Reading the existing object first turns generation into
"mint once, then never touch again".

Caveat that must stay documented: `lookup` needs a live API server, so under
`helm template` / `--dry-run` it always returns empty and a fresh value is
minted on every render. That is why this path is opt-in (secrets.create) and
why `helm template` output for it must never be committed or diffed as if it
were stable.

Arguments (dict): namespace, name, key, length.
*/ -}}
{{- define "lumo-platform.managedSecretValue" -}}
{{- $existing := lookup "v1" "Secret" .namespace .name -}}
{{- if and $existing (hasKey ($existing.data | default dict) .key) -}}
{{- index $existing.data .key -}}
{{- else -}}
{{- randAlphaNum (int .length) | b64enc -}}
{{- end -}}
{{- end }}

{{/* Scope every scheduler/policy selector to one Helm release. */}}
{{- define "lumo-platform.topology" -}}
{{- if .root.Values.availability.topologySpread.enabled }}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: {{ .root.Values.availability.topologySpread.topologyKey | quote }}
    whenUnsatisfiable: {{ .root.Values.availability.topologySpread.whenUnsatisfiable }}
    labelSelector:
      matchLabels:
        lumo.dev/service: {{ .service }}
        app.kubernetes.io/instance: {{ .root.Release.Name | quote }}
{{- end }}
{{- end }}

{{/* Shared runtime execution configuration. No new credentials are injected. */}}
{{- define "lumo-platform.execution-env" -}}
{{- if .Values.dshExecution.automationTriggers }}
- name: LUMO_AUTOMATION_TRIGGERS
  value: {{ .Values.dshExecution.automationTriggers | toJson | quote }}
{{- end }}
- name: LUMO_HOST_PROJECT_BINDINGS
  value: {{ .Values.dshExecution.hostProjectBindings | toJson | quote }}
- name: LUMO_REMOTE_PROJECT_BINDINGS
  value: {{ .Values.dshExecution.remoteProjectBindings | toJson | quote }}
- name: LUMO_TASK_ISOLATION
  value: {{ .Values.dshExecution.taskIsolation | quote }}
- name: LUMO_HUNG_RETRY_LIMIT
  value: {{ .Values.dshExecution.hungRetryLimit | quote }}
- name: LUMO_AGENT_HUNG_TIMEOUT_MS
  value: {{ .Values.dshExecution.hungTimeoutMs | quote }}
- name: LUMO_AGENT_WATCHDOG_INTERVAL_MS
  value: {{ .Values.dshExecution.watchdogIntervalMs | quote }}
- name: LUMO_ADAPTER_REGISTRY_URL
  value: {{ .Values.dshExecution.adapterRegistryUrl | quote }}
- name: LUMO_CLI_AGENT_GATEWAY_URL
  value: {{ .Values.dshExecution.cliAgentGatewayUrl | quote }}
- name: LUMO_ADAPTER_TIMEOUT_MS
  value: {{ .Values.dshExecution.adapterTimeoutMs | quote }}
- name: LUMO_REMOTE_ADAPTER_ID
  value: {{ .Values.dshExecution.remoteAdapterId | quote }}
- name: LUMO_REMOTE_ADAPTER_CAPABILITIES
  value: {{ join "," .Values.dshExecution.remoteAdapterCapabilities | quote }}
{{- end }}
