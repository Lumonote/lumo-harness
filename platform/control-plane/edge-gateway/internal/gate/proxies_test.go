package gate

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTrustedProxyChain(t *testing.T) {
	if _, err := ParseTrustedProxies([]string{"bad"}); err == nil {
		t.Fatal("invalid CIDR accepted")
	}
	trusted, err := ParseTrustedProxies([]string{"10.0.0.0/8", "2001:db8::/32"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		trusted TrustedProxies
		peer    string
		xff     []string
		want    string
	}{
		{nil, "10.0.0.1:111", []string{"192.0.2.1"}, "10.0.0.1"},
		{trusted, "192.0.2.1:111", []string{"198.51.100.3"}, "192.0.2.1"},
		{trusted, "10.0.0.1:111", []string{"192.0.2.2, 198.51.100.3", "10.1.2.3"}, "198.51.100.3"},
		{trusted, "[2001:db8::1]:111", []string{"192.0.2.2, broken"}, "2001:db8::1"},
		{trusted, "[2001:db8::1]:111", []string{"192.0.2.2, 10.1.2.3"}, "192.0.2.2"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = tc.peer
		for _, h := range tc.xff {
			r.Header.Add("X-Forwarded-For", h)
		}
		tc.trusted.Wrap(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			if got := ClientIP(r); got != tc.want || r.Header.Get("X-Forwarded-For") != "" {
				t.Fatalf("%v got %s", tc, got)
			}
		})).ServeHTTP(httptest.NewRecorder(), r)
	}
}
