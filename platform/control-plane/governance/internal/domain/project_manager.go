package domain

import "time"

type ManagerSettings struct {
	Notify        string `json:"notify,omitempty"`
	ReviewRepeat  bool   `json:"review_repeat,omitempty"`
	Revision      int    `json:"revision"`
	Enabled       bool   `json:"enabled"`
	Minutes       int    `json:"minutes"`
	EscalateHours int    `json:"escalate_hours"`
	Daily         bool   `json:"daily"`
	Weekly        bool   `json:"weekly"`
	HourUTC       int    `json:"hour_utc"`
	Weekday       int    `json:"weekday"` // ISO, Monday = 1
}

func DefaultManagerSettings() ManagerSettings {
	return ManagerSettings{Minutes: 60, EscalateHours: 24, Daily: true, Weekly: true, HourUTC: 9, Weekday: 5}
}

func (m ManagerSettings) Valid() bool {
	return (m.Notify == "" || m.Notify == "owners" || m.Notify == "members") && m.Revision >= 0 && (m.Minutes == 15 || m.Minutes == 60 || m.Minutes == 240) && m.EscalateHours >= 1 && m.EscalateHours <= 720 && m.HourUTC >= 0 && m.HourUTC < 24 && m.Weekday >= 1 && m.Weekday <= 7
}

type ReportSlot struct {
	Kind string
	At   time.Time
}

// Only the latest missed boundary of each kind is recoverable. Never invent
// historical observations for an outage or for time before opting in.
func (m ManagerSettings) Schedule(last, now time.Time) (time.Time, []ReportSlot) {
	if !m.Enabled {
		return time.Time{}, nil
	}
	now = now.UTC()
	next := now.Add(time.Duration(m.Minutes) * time.Minute)
	day := time.Date(now.Year(), now.Month(), now.Day(), m.HourUTC, 0, 0, 0, time.UTC)
	if day.After(now) {
		day = day.AddDate(0, 0, -1)
	}
	var slots []ReportSlot
	check := func(kind string, at time.Time, days int) {
		if at.After(last) {
			slots = append(slots, ReportSlot{kind, at})
		}
		if following := at.AddDate(0, 0, days); following.Before(next) {
			next = following
		}
	}
	if m.Daily {
		check("daily", day, 1)
	}
	if m.Weekly {
		check("weekly", day.AddDate(0, 0, -((int(day.Weekday())-m.Weekday+7)%7)), 7)
	}
	return next, slots
}

// No instruction, checkpoint text, participant or execution evidence goes
// into a report. Resolve current titles only after task authorization.
type InspectionFact struct {
	Task      string     `json:"task"`
	Run       string     `json:"run"`
	Updated   time.Time  `json:"updated"`
	Risk      string     `json:"risk,omitempty"`
	Since     *time.Time `json:"since,omitempty"`
	Escalated bool       `json:"escalated,omitempty"`
	Accepted  bool       `json:"accepted,omitempty"`
	Review    bool       `json:"review,omitempty"`
	Active    bool       `json:"active,omitempty"`
}

func InspectionRisk(i WorkforceProgressItem) string {
	if i.Task.BusinessState == BusinessDone || i.Task.BusinessState == BusinessArchived || i.Task.State == DelegationCancelled {
		return ""
	}
	switch {
	case i.Task.State == DelegationFailed:
		return "failed"
	case i.Task.BusinessState == BusinessRejected:
		return "rejected"
	case i.Health.Blocked:
		return "blocked"
	case i.Health.Overdue:
		return "overdue"
	case i.Progress != nil && i.Run != nil && i.Progress.RunID == i.Run.ID && i.Progress.Status == "at_risk":
		return "at_risk"
	case i.Health.Stale:
		return "stale"
	}
	return ""
}

func InspectTask(i WorkforceProgressItem, prior InspectionFact, now time.Time, hours int) InspectionFact {
	f := InspectionFact{Task: i.Task.ID, Updated: i.Task.UpdatedAt.UTC(), Accepted: i.Task.BusinessState == BusinessDone, Review: i.Health.AwaitingReview, Active: DelegationStateActive(i.Task.State), Risk: InspectionRisk(i)}
	if i.Run != nil {
		f.Run = i.Run.ID
		if i.Run.CreatedAt.After(f.Updated) {
			f.Updated = i.Run.CreatedAt.UTC()
		}
		if i.Progress != nil && i.Progress.RunID == f.Run && i.Progress.UpdatedAt.After(f.Updated) {
			f.Updated = i.Progress.UpdatedAt.UTC()
		}
	}
	if f.Risk != "" {
		if prior.Task == f.Task && prior.Run == f.Run && prior.Risk != "" && prior.Since != nil && !prior.Since.After(now) {
			f.Since = prior.Since
		} else {
			since := now.UTC()
			f.Since = &since
		}
		f.Escalated = now.Sub(*f.Since) >= time.Duration(hours)*time.Hour
	}
	return f
}

// Even if no rows change, health can change at the next deadline, inactivity
// threshold or escalation. Deadlines use the same boundaries as ProgressHealth.
func RevisitInspection(i WorkforceProgressItem, f InspectionFact, now time.Time, hours int) *time.Time {
	if f.Accepted || i.Task.BusinessState == BusinessArchived || i.Task.State == DelegationCancelled {
		return nil
	}
	var next time.Time
	consider := func(t time.Time) {
		if t.After(now) && (next.IsZero() || t.Before(next)) {
			next = t
		}
	}
	if f.Since != nil && !f.Escalated {
		consider(f.Since.Add(time.Duration(hours) * time.Hour))
	}
	if i.ReminderHours > 0 {
		consider(f.Updated.Add(time.Duration(i.ReminderHours) * time.Hour))
		if day, err := time.Parse(time.DateOnly, i.Commitment); err == nil {
			consider(day.AddDate(0, 0, 1))
		}
	} else if f.Active {
		updated := i.Task.CreatedAt
		if i.Run != nil {
			updated = i.Run.CreatedAt
		}
		if i.Progress != nil && i.Run != nil && i.Progress.RunID == i.Run.ID {
			updated = i.Progress.UpdatedAt
		}
		consider(updated.Add(24 * time.Hour))
	}
	if i.Progress != nil && i.Run != nil && i.Progress.RunID == i.Run.ID && i.Progress.DueAt != nil {
		consider(i.Progress.DueAt.Add(time.Microsecond))
	}
	if next.IsZero() {
		return nil
	}
	return &next
}
