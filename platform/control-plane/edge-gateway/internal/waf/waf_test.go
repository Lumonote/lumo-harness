package waf

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// 用一个会记录是否被调用的下游，判断 WAF 是否放行。
func wrap(rules Rules, allow *bool) http.Handler {
	*allow = false
	return Middleware(rules)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		*allow = true
	}))
}

func TestWAFBoundaries(t *testing.T) {
	for _, tc := range []struct {
		url    string
		rules  Rules
		status int
	}{
		{"/api/foo", DefaultRules(), 200}, {"/a/b?x=1&y=hello", DefaultRules(), 200}, {"/file..txt", DefaultRules(), 200},
		{"/../etc/passwd", DefaultRules(), 400}, {"/a/..%2f..%2fsecret", DefaultRules(), 400}, {"/a/b/../c", DefaultRules(), 400},
		{"/a/%252e%252e/b", DefaultRules(), 400}, {"/a%0d", DefaultRules(), 400}, {"/a?x=%0a", DefaultRules(), 400}, {"/a?x=%zz", DefaultRules(), 400},
		{"/aaaaaaaaaaaa", Rules{MaxPathLen: 8}, 400}, {"/x?q=aaaaaaaaaaaaaaaaaa", Rules{MaxQueryLen: 10}, 400}, {"/ok?q=1", Rules{MaxPathLen: 8, MaxQueryLen: 10}, 200},
	} {
		t.Run(tc.url, func(t *testing.T) {
			var allowed bool
			w := httptest.NewRecorder()
			wrap(tc.rules, &allowed).ServeHTTP(w, httptest.NewRequest("GET", tc.url, nil))
			if w.Code != tc.status || allowed != (tc.status == 200) {
				t.Fatalf("status %d allowed %t", w.Code, allowed)
			}
		})
	}
}

func TestWAF_ControlBytes(t *testing.T) {
	// 控制字符（含 NUL 0x00、DEL 0x7F、以及 0x1F 段）都应在检测范围内；
	// 它们无法经正常 HTTP 传输，故直接测 hasControlByte 这个判定核心。
	cases := map[string]bool{
		"normal-path":   false,
		"with\ttab":     true,
		"with\nnewline": true,
		"has\x00nul":    true,
		"has\x7fdel":    true,
		"has\x1fctrl":   true,
	}
	for in, want := range cases {
		if got := hasControlByte(in); got != want {
			t.Errorf("hasControlByte(%q)=%v, want %v", in, got, want)
		}
	}
}
