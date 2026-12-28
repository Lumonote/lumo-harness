package sandbox

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image/jpeg"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	browserWidth      = 1024
	browserHeight     = 640
	browserReplyLimit = 320 << 10
)

var dnsLabel = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

// Allow exact DNS names, optionally with a specific port. Reject numeric host
// aliases too, since URL parsers may normalize them to IP addresses.
func browserAuthority(authority string) bool {
	host, port, explicit := strings.Cut(authority, ":")
	if explicit {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
			return false
		}
	}
	if len(host) > 253 || host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	last := labels[len(labels)-1]
	return last[0] >= 'a' && last[0] <= 'z'
}

func validBrowserHosts(hosts []string) bool {
	if len(hosts) > 32 {
		return false
	}
	seen := make(map[string]bool, len(hosts))
	for _, host := range hosts {
		if seen[host] || !browserAuthority(host) {
			return false
		}
		seen[host] = true
	}
	return true
}

func browserURL(text string) *url.URL {
	if len(text) > 2048 || strings.ContainsAny(text, " \t\r\n\\") ||
		!(strings.HasPrefix(text, "https://") || strings.HasPrefix(text, "http://")) {
		return nil
	}
	u, err := url.Parse(text)
	if err != nil || u.User != nil || !browserAuthority(strings.ToLower(u.Host)) {
		return nil
	}
	return u
}

func browserAllowed(hosts []string, text string) bool {
	u := browserURL(text)
	if u == nil {
		return false
	}
	host, port := strings.ToLower(u.Hostname()), u.Port()
	standard := "443"
	if u.Scheme == "http" {
		standard = "80"
	}
	if port == "" {
		port = standard
	}
	for _, entry := range hosts {
		if entry == host+":"+port || (entry == host && port == standard) {
			return true
		}
	}
	return false
}

func validBrowser(r Request) bool {
	switch r.Event {
	case "click":
		return r.Text == nil && r.X >= 0 && r.X < browserWidth && r.Y >= 0 && r.Y < browserHeight
	case "scroll":
		return r.Text == nil && r.X >= -2048 && r.X <= 2048 && r.Y >= -2048 && r.Y <= 2048 && (r.X != 0 || r.Y != 0)
	case "screenshot":
		return r.Text == nil && r.X == 0 && r.Y == 0
	}
	if r.X != 0 || r.Y != 0 || r.Text == nil || !utf8.ValidString(*r.Text) || strings.ContainsRune(*r.Text, 0) {
		return false
	}
	text := *r.Text
	switch r.Event {
	case "html":
		return len(text) <= 32<<10 && strings.TrimSpace(text) != ""
	case "open":
		return browserURL(text) != nil
	case "type":
		return len(text) > 0 && len(text) <= 4096
	case "press":
		switch text {
		case "Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown":
			return true
		}
	}
	return false
}

type browserFrame struct {
	Controls string `json:"controls,omitempty"`
	Image    string `json:"image"`
	Title    string `json:"title"`
}

func browserAction(ctx context.Context, runner toolRunner, p Profile, id string, r Request) (any, error) {
	if p.Language != "browser" || !validBrowser(r) || !validBrowserHosts(p.BrowserHosts) {
		return nil, ErrInvalid
	}
	hosts := p.BrowserHosts
	if p.Network == "" || p.Network == "none" {
		hosts = nil
	}
	if r.Event == "open" && !browserAllowed(hosts, *r.Text) {
		return nil, ErrDenied
	}
	payload, err := json.Marshal(struct {
		Event string   `json:"event"`
		Text  *string  `json:"text,omitempty"`
		X     int      `json:"x"`
		Y     int      `json:"y"`
		Hosts []string `json:"hosts,omitempty"`
	}{r.Event, r.Text, r.X, r.Y, hosts})
	if err != nil {
		return nil, ErrInvalid
	}
	result, err := runner.RunTool(ctx, id, []string{"python3", "-I", "-B", "-c", browserDriver}, string(payload), browserReplyLimit)
	if err != nil {
		return nil, err
	}

	// Treat the container's response as untrusted. Only return its bounded
	// title and a single JPEG with the viewport dimensions expected by clicks.
	var frame browserFrame
	if len(result) > browserReplyLimit || json.Unmarshal([]byte(result), &frame) != nil || utf8.RuneCountInString(frame.Title) > 160 || len(frame.Controls) > 4096 || strings.ContainsRune(frame.Controls, 0) {
		return nil, ErrRuntime
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(frame.Image)
	if err != nil || len(raw) < 4 || !bytes.HasSuffix(raw, []byte{0xff, 0xd9}) {
		return nil, ErrRuntime
	}
	size, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil || size.Width != browserWidth || size.Height != browserHeight {
		return nil, ErrRuntime
	}
	return frame, nil
}
