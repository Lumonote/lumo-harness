package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/lumo-harness/platform/flows/internal/cron"
)

type schedulePreviewRequest struct {
	Spec     string `json:"spec"`
	StopDate string `json:"stopDate"`
}
type schedulePreview struct {
	Spec     string      `json:"spec"`
	Timezone string      `json:"timezone"`
	Next     []time.Time `json:"next"`
	StopAt   *time.Time  `json:"stopAt"`
}

// Preview and the scheduler share the parser, including DST and missed-fire
// semantics. A stop date includes that local calendar day, then stops at the
// next local midnight; adding 24 hours would be wrong on DST boundaries.
func previewSchedule(req schedulePreviewRequest, now time.Time, loc *time.Location) (schedulePreview, error) {
	out := schedulePreview{Spec: strings.TrimSpace(req.Spec), Next: []time.Time{}}
	sched, err := cron.Parse(out.Spec, loc)
	if err != nil {
		return out, err
	}
	out.Timezone = sched.Location().String()
	if req.StopDate != "" {
		day, e := time.ParseInLocation("2006-01-02", req.StopDate, sched.Location())
		if e != nil {
			return out, errors.New("停止日期无效")
		}
		stop := day.AddDate(0, 0, 1)
		out.StopAt = &stop
	}
	after := now
	for i := 0; i < 3; i++ {
		next, e := sched.Next(after)
		if e != nil {
			return out, e
		}
		if out.StopAt != nil && !next.Before(*out.StopAt) {
			break
		}
		out.Next = append(out.Next, next)
		after = next
	}
	return out, nil
}

func (s *Server) previewCronSchedule(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	if _, ok = s.requireProjectMember(w, r, r.PathValue("pid"), c); !ok {
		return
	}
	var req schedulePreviewRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || len(req.Spec) > 2048 {
		writeJSON(w, 400, map[string]string{"error": "invalid schedule"})
		return
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		writeJSON(w, 400, map[string]string{"error": "one schedule object required"})
		return
	}
	zone := os.Getenv("LUMO_FLOW_CRON_TZ")
	if zone == "" {
		zone = "UTC"
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		writeJSON(w, 503, map[string]string{"error": "scheduler timezone unavailable"})
		return
	}
	out, err := previewSchedule(req, time.Now(), loc)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}

func (s *Server) automationStatus(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	if _, err := s.store.ProjectRole(r.Context(), r.PathValue("pid"), c.realm, c.user); err != nil {
		s.recoveryError(w, err)
		return
	}
	items, err := s.store.AutomationStatuses(r.Context(), c.realm, r.PathValue("pid"))
	if err != nil {
		s.recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"items": items})
}
