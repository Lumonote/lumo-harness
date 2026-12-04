package domain

import (
	"encoding/json"
	"time"
)

const TrustedDeliveryVersion = 1

type DeliveryExecutionContext struct {
	Engine        string   `json:"engine"`
	Model         string   `json:"model"`
	ContextDigest string   `json:"context_digest"`
	Capabilities  []string `json:"capabilities"`
}

// TrustedDeliveryContract is immutable for an execution attempt. Capability and
// authorization facts are populated by governance, never selected by a browser.
type TrustedDeliveryContract struct {
	ExecutionContext      *DeliveryExecutionContext `json:"execution_context,omitempty"`
	Version               int                       `json:"version"`
	Realm                 string                    `json:"realm"`
	TaskID                string                    `json:"task_id"`
	RunID                 string                    `json:"run_id"`
	Attempt               int                       `json:"attempt"`
	Kind                  string                    `json:"kind"`
	ResponsibleUserID     string                    `json:"responsible_user_id"`
	ReviewerUserID        string                    `json:"reviewer_user_id"`
	WorkerID              string                    `json:"worker_id"`
	NodeID                string                    `json:"node_id"`
	SessionRef            string                    `json:"session_ref"`
	InputDigest           string                    `json:"input_digest"`
	AuthorizationRevision string                    `json:"authorization_revision"`
	Capabilities          []string                  `json:"capabilities"`
	CapabilityRevision    string                    `json:"capability_revision"`
	Intent                string                    `json:"intent"`
	IntentContract        *IntentContract           `json:"intent_contract,omitempty"`
}

type DeliveryEffect struct {
	ID             string `json:"id"`
	ContractDigest string `json:"contract_digest"`
	Capability     string `json:"capability"`
	RequestDigest  string `json:"request_digest"`
	State          string `json:"state"`
	ReceiptDigest  string `json:"receipt_digest,omitempty"`
	ExternalID     string `json:"external_id,omitempty"`
}

type TrustedDeliveryManifest struct {
	EffectsState   string            `json:"effects_state"`
	Version        int               `json:"version"`
	ContractDigest string            `json:"contract_digest"`
	Output         RunOutputManifest `json:"output"`
	Artifacts      []TaskArtifact    `json:"artifacts"`
	Effects        []DeliveryEffect  `json:"effects"`
}

type TrustedDeliveryReview struct {
	ResolutionDigest      string    `json:"resolution_digest,omitempty"`
	ContractDigest        string    `json:"contract_digest"`
	ManifestDigest        string    `json:"manifest_digest"`
	Verdict               string    `json:"verdict"`
	ReviewerUserID        string    `json:"reviewer_user_id,omitempty"`
	AuthorizationRevision string    `json:"authorization_revision,omitempty"`
	CreatedAt             time.Time `json:"created_at,omitempty"`
}

type TrustedDelivery struct {
	Interruption       *DeliveryInterruption     `json:"interruption,omitempty"`
	InterruptionDigest string                    `json:"interruption_digest,omitempty"`
	Resolution         *DeliveryEffectResolution `json:"resolution,omitempty"`
	ResolutionDigest   string                    `json:"resolution_digest,omitempty"`
	Contract           TrustedDeliveryContract   `json:"contract"`
	ContractDigest     string                    `json:"contract_digest"`
	Manifest           *TrustedDeliveryManifest  `json:"manifest,omitempty"`
	ManifestDigest     string                    `json:"manifest_digest,omitempty"`
	Review             *TrustedDeliveryReview    `json:"review,omitempty"`
}

// A stopped operational result is separate from an acceptable delivery. The
// original pending ledger remains unchanged when independent evidence clears it.
type DeliveryInterruption struct {
	ContractDigest   string           `json:"contract_digest"`
	ExecutionStopped bool             `json:"execution_stopped"`
	Result           json.RawMessage  `json:"result"`
	Effects          []DeliveryEffect `json:"effects"`
}

type DeliveryEvidenceReference struct {
	TaskID     string `json:"task_id"`
	RunID      string `json:"run_id"`
	ArtifactID string `json:"artifact_id"`
	SHA256     string `json:"sha256"`
}
type DeliveryEffectObservation struct {
	Capability   string                      `json:"capability"`
	Disposition  string                      `json:"disposition"`
	Statement    string                      `json:"statement"`
	ResourceRefs []string                    `json:"resource_refs"`
	Evidence     []DeliveryEvidenceReference `json:"evidence"`
}
type DeliveryEffectResolution struct {
	InterruptionDigest     string                      `json:"interruption_digest,omitempty"`
	EvidenceAuthorizations map[string]string           `json:"evidence_authorizations,omitempty"`
	ContractDigest         string                      `json:"contract_digest"`
	ManifestDigest         string                      `json:"manifest_digest"`
	Observations           []DeliveryEffectObservation `json:"observations"`
	ReviewerUserID         string                      `json:"reviewer_user_id,omitempty"`
	AuthorizationRevision  string                      `json:"authorization_revision,omitempty"`
	CreatedAt              time.Time                   `json:"created_at,omitempty"`
}
