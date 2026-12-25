package gateway

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

func TestThreadExpectedConnectorVersionRejectsBeforeDispatch(t *testing.T) {
	calls := 0
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { calls++; return nil, errors.New("must not dispatch") })
	inv.ExpectedConnectorVersion = 1
	reg.conn.Version = 2
	if _, _, err := g.Validate(context.Background(), caller, inv); !errors.Is(err, domain.ErrOperation) {
		t.Fatalf("validation accepted changed version: %v", err)
	}
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOperation) {
		t.Fatalf("dispatch accepted changed version: %v", err)
	}
	if calls != 0 {
		t.Fatal("changed operation reached provider")
	}
}
