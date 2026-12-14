package gate

import (
	"fmt"
	"net/http"
	"net/netip"
	"strings"
)

type TrustedProxies []netip.Prefix

func ParseTrustedProxies(values []string) (TrustedProxies, error) {
	out := make(TrustedProxies, 0, len(values))
	for _, v := range values {
		p, err := netip.ParsePrefix(v)
		if err != nil || p.Addr().Is4In6() {
			return nil, fmt.Errorf("invalid trusted proxy network %q", v)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

func (p TrustedProxies) contains(a netip.Addr) bool {
	for _, network := range p {
		if network.Contains(a) {
			return true
		}
	}
	return false
}

// Only consume hops appended by trusted peers, reading right to left. A broken
// chain falls back to the transport peer. The proxy regenerates forwarding headers.
func (p TrustedProxies) resolve(peer netip.Addr, headers []string) netip.Addr {
	current := peer
	for i := len(headers) - 1; i >= 0 && p.contains(current); i-- {
		hops := strings.Split(headers[i], ",")
		for j := len(hops) - 1; j >= 0 && p.contains(current); j-- {
			ip, err := netip.ParseAddr(strings.TrimSpace(hops[j]))
			if err != nil || ip.Zone() != "" {
				return peer
			}
			current = ip.Unmap()
		}
	}
	return current
}

func (p TrustedProxies) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if peer, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
			ip := p.resolve(peer.Addr().Unmap(), r.Header.Values("X-Forwarded-For"))
			r.RemoteAddr = netip.AddrPortFrom(ip, peer.Port()).String()
		}
		for _, h := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP"} {
			r.Header.Del(h)
		}
		next.ServeHTTP(w, r)
	})
}
