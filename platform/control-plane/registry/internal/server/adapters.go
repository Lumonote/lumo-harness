package server

import (
	"encoding/json"
	"github.com/lumo-harness/platform/registry/internal/adapters"
	"io"
	"net/http"
)

// This internal route is protected by the control-plane bearer middleware.
func (a *api) adapters(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		items, err := a.store.Adapters(r.Context(), r.URL.Query().Get("realm"))
		if err != nil {
			writeErr(w, 503, "adapter registry unavailable")
			return
		}
		writeJSON(w, 200, map[string]any{"items": items})
	case http.MethodPost:
		var registration adapters.Registration
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&registration) != nil || registration.Validate() != nil {
			writeErr(w, 400, "invalid adapter registration")
			return
		}
		if decoder.Decode(new(any)) != io.EOF {
			writeErr(w, 400, "unexpected trailing adapter data")
			return
		}
		if realm := r.Header.Get("X-Lumo-Realm"); realm != "" && realm != registration.Realm {
			writeErr(w, 403, "adapter realm mismatch")
			return
		}
		result, err := a.store.UpsertAdapter(r.Context(), registration)
		if err != nil {
			writeErr(w, 503, "adapter registry unavailable")
			return
		}
		writeJSON(w, 200, result)
	default:
		writeErr(w, 405, "GET or POST required")
	}
}
