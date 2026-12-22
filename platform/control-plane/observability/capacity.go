package observability

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// CapacityPolicy is shared only by the scheduled flow worker and the model
// gateway. Omitting either side disables unattended waiting.
type CapacityPolicy struct {
	Mode   string
	secret string
}

func NewCapacityPolicy(mode, secret, controlToken string) (CapacityPolicy, error) {
	if mode == "" || mode == "off" {
		return CapacityPolicy{}, nil
	}
	if (mode != "auto" && mode != "shadow") || len(strings.TrimSpace(secret)) < 32 || strings.TrimSpace(controlToken) == "" || strings.TrimSpace(secret) == strings.TrimSpace(controlToken) {
		return CapacityPolicy{}, errors.New("capacity recovery requires auto/shadow mode, control-plane authentication and an independent secret of at least 32 bytes")
	}
	return CapacityPolicy{mode, secret}, nil
}

const FlowAnswerPath = "/v1/internal/flows/answers"
const FlowAnswerResumePath = FlowAnswerPath + "/resume"
const CapacityReceiptHeader = "X-Lumo-Capacity-Receipt"

type FlowAnswerClaim struct {
	Identity  Identity `json:"identity"`
	Trace     string   `json:"trace"`
	Operation string   `json:"operation"`
	Mode      string   `json:"mode"`
	Expires   int64    `json:"expires"`
	Receipt   string   `json:"receipt,omitempty"`
}

var invalidFlowClaim = errors.New("invalid or expired scheduled answer authorization")
var wakeTrace = regexp.MustCompile(`^flow-trigger-[1-9][0-9]{0,19}$`)
var capacityReceipt = regexp.MustCompile(`^[a-f0-9]{32}$`)

func ValidCapacityReceipt(value string) bool { return capacityReceipt.MatchString(value) }

func (c FlowAnswerClaim) valid(policy CapacityPolicy) bool {
	if c.Receipt != "" && (policy.Mode != "auto" || !ValidCapacityReceipt(c.Receipt)) {
		return false
	}
	if len(policy.secret) < 32 || c.Mode != policy.Mode || c.Expires <= time.Now().Unix() || c.Expires > time.Now().Add(30*time.Second).Unix() ||
		!wakeTrace.MatchString(c.Trace) || len(c.Operation) != 64 || !identityID.MatchString(c.Identity.DeptID) || !identityID.MatchString(c.Identity.ProjectID) ||
		!identityID.MatchString(c.Identity.Realm) || !identityID.MatchString(c.Identity.UserID) || len(c.Identity.Roles) == 0 || len(c.Identity.Roles) > 32 {
		return false
	}
	for _, role := range c.Identity.Roles {
		if !identityRole.MatchString(role) {
			return false
		}
	}
	_, err := hex.DecodeString(c.Operation)
	return err == nil
}

func (p CapacityPolicy) signature(path, encoded string, payload []byte) []byte {
	mac := hmac.New(sha256.New, []byte(p.secret))
	mac.Write([]byte("POST " + path + "\n" + encoded + "\n"))
	mac.Write(payload)
	return mac.Sum(nil)
}

// Bind the exact body and the complete billing identity. Never authorize a
// replay using caller-selected X-Lumo-Component, Feature, or Trace alone.
func (p CapacityPolicy) SignFlowAnswer(req *http.Request, payload []byte, id Identity, trace, operation string) error {
	return p.SignAnswerAttempt(req, payload, id, trace, operation, "")
}

// A distinct endpoint keeps older gateways from accepting a recovery as a new request.
func (p CapacityPolicy) SignAnswerAttempt(req *http.Request, payload []byte, id Identity, trace, operation, receipt string) error {
	claim := FlowAnswerClaim{id, trace, operation, p.Mode, time.Now().Add(20 * time.Second).Unix(), receipt}
	if !claim.valid(p) {
		return invalidFlowClaim
	}
	raw, err := json.Marshal(claim)
	if err != nil {
		return err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	req.Header.Set("X-Lumo-Flow-Claim", encoded)
	req.Header.Set("X-Lumo-Flow-Signature", base64.RawURLEncoding.EncodeToString(p.signature(req.URL.Path, encoded, payload)))
	return nil
}

func (p CapacityPolicy) VerifyFlowAnswer(req *http.Request, payload []byte) (FlowAnswerClaim, error) {
	var claim FlowAnswerClaim
	encoded := req.Header.Get("X-Lumo-Flow-Claim")
	signature := req.Header.Get("X-Lumo-Flow-Signature")
	if len(p.secret) < 32 || len(encoded) > 8192 || len(signature) > 64 || req.Method != "POST" || (req.URL.Path != FlowAnswerPath && req.URL.Path != FlowAnswerResumePath) || req.URL.RawQuery != "" {
		return claim, invalidFlowClaim
	}
	mac, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil || !hmac.Equal(mac, p.signature(req.URL.Path, encoded, payload)) {
		return claim, invalidFlowClaim
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || json.Unmarshal(raw, &claim) != nil || !claim.valid(p) || (claim.Receipt != "") != (req.URL.Path == FlowAnswerResumePath) {
		return FlowAnswerClaim{}, invalidFlowClaim
	}
	return claim, nil
}
