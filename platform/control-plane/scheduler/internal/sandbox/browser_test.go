package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

func browserText(s string) *string { return &s }

func TestBrowserValidation(t *testing.T) {
	for _, r := range []Request{
		{Event: "html", Text: browserText("<input>")},
		{Event: "open", Text: browserText("https://docs.intra:8443/test?a=b")},
		{Event: "click", X: 1023, Y: 639}, {Event: "scroll", Y: -2048},
		{Event: "type", Text: browserText("  输入 ")}, {Event: "press", Text: browserText("Enter")}, {Event: "screenshot"},
	} {
		if !validBrowser(r) {
			t.Errorf("invalid %s", r.Event)
		}
	}
	for _, r := range []Request{
		{Event: "html"}, {Event: "html", Text: browserText(strings.Repeat("文", 11000))},
		{Event: "open", Text: browserText("file:///tmp/test")},
		{Event: "open", Text: browserText("https://user:pw@docs.intra/")},
		{Event: "click", X: 1024}, {Event: "click", Y: -1}, {Event: "scroll", Y: 2049},
		{Event: "scroll"}, {Event: "type", Text: browserText("\x00")},
		{Event: "type", Text: browserText(strings.Repeat("x", 4097))},
		{Event: "press", Text: browserText("Control+L")}, {Event: "screenshot", Text: browserText("")},
		{Event: "evaluate", Text: browserText("1+1")},
	} {
		if validBrowser(r) {
			t.Errorf("accepted invalid %s", r.Event)
		}
	}
}

func TestBrowserHostPolicy(t *testing.T) {
	hosts := []string{"docs.intra", "app.intra:8443", "portal"}
	if !validBrowserHosts(hosts) || !validBrowserHosts(nil) {
		t.Fatal("invalid profile hosts")
	}
	for _, h := range []string{"", "localhost", "x.localhost", "127.0.0.1", "0x7f000001", "[::1]", "*.intra", "docs.intra:0", "docs.intra:65536", "docs.intra:", "UPPER.intra", "site/path", "user@site", "docs.intra."} {
		if validBrowserHosts([]string{h}) {
			t.Errorf("accepted %q", h)
		}
	}
	if validBrowserHosts([]string{"a", "a"}) {
		t.Fatal("accepted duplicates")
	}
	for _, url := range []string{"http://portal", "https://DOCS.intra:443/", "https://app.intra:8443/path?x=1"} {
		if !browserAllowed(hosts, url) {
			t.Errorf("blocked %q", url)
		}
	}
	for _, url := range []string{"https://docs.intra.other", "http://docs.intra:8080/", "https://app.intra", "https://docs.intra@other.test", "https://other.test\\@docs.intra", "data:text/html,x", "//portal", "https://docs.intra./", "javascript:alert(1)"} {
		if browserAllowed(hosts, url) {
			t.Errorf("accepted %q", url)
		}
	}
}

type browserTestTool struct {
	argv  []string
	input string
	reply string
}

func (f *browserTestTool) RunTool(ctx context.Context, id string, args []string, input string, limit int) (string, error) {
	if id != testContainer || limit != browserReplyLimit {
		return "", ErrRuntime
	}
	f.argv = args
	f.input = input
	return f.reply, nil
}

func TestBrowserActionBoundary(t *testing.T) {
	var raw bytes.Buffer
	if err := jpeg.Encode(&raw, image.NewGray(image.Rect(0, 0, 1024, 640)), nil); err != nil {
		t.Fatal(err)
	}
	want := browserFrame{Image: base64.StdEncoding.EncodeToString(raw.Bytes()), Title: "页面"}
	body, _ := json.Marshal(want)
	f := &browserTestTool{reply: string(body)}
	p := Profile{Language: "browser", Network: "none", BrowserHosts: []string{"docs.intra"}}
	open := Request{Event: "open", Text: browserText("https://docs.intra/")}
	apply := func(r Request) (any, error) { return browserAction(t.Context(), f, p, testContainer, r) }
	if _, err := apply(open); !errors.Is(err, ErrDenied) || f.argv != nil {
		t.Fatalf("offline navigation %v", err)
	}
	p.Network = "intranet"
	if _, err := apply(Request{Event: "open", Text: browserText("https://other.intra/")}); !errors.Is(err, ErrDenied) || f.argv != nil {
		t.Fatalf("unlisted navigation %v", err)
	}
	if got, err := apply(open); err != nil || got != want {
		t.Fatalf("expected frame: %v", err)
	}
	request := Request{Event: "type", Text: browserText("sensitive input")}
	if got, err := apply(request); err != nil || got != want {
		t.Fatalf("type: %v", err)
	}
	if !slices.Equal(f.argv, []string{"python3", "-I", "-B", "-c", browserDriver}) || strings.Contains(strings.Join(f.argv, " "), *request.Text) || !strings.Contains(f.input, *request.Text) {
		t.Fatal("unexpected data in command")
	}
	for _, bad := range []string{"", `{"image":"not a JPEG"}`, strings.Repeat("x", browserReplyLimit+1)} {
		f.reply = bad
		if _, err := apply(Request{Event: "screenshot"}); !errors.Is(err, ErrRuntime) {
			t.Fatal("invalid frame accepted")
		}
	}
}

func TestBrowserDriverPolicy(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("requires python3")
	}
	// Exercise the exact Python policy with inert page and route fixtures. The
	// local unit test never launches a browser or makes a network request.
	source, _, ok := strings.Cut(browserDriver, `if __name__ == "__main__":`)
	if !ok {
		t.Fatal("missing client entry point")
	}
	source += `
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
hosts = ("docs.intra", "api.intra:8443")
assert allowed("https://docs.intra/abc", hosts)
assert allowed("https://api.intra:8443/abc", hosts)
for url in ("file:///tmp/x", "http://localhost", "https://docs.intra.evil",
            "http://docs.intra:8443", "https://info@docs.intra", "https://api.intra"):
    assert not allowed(url, hosts), url

async def check():
    response = SimpleNamespace(status=302, dispose=AsyncMock())
    route = SimpleNamespace(request=SimpleNamespace(url="https://docs.intra"),
                            fetch=AsyncMock(return_value=response),
                            fulfill=AsyncMock(), abort=AsyncMock())
    await forward(route, ())
    route.fetch.assert_not_called()
    await forward(route, hosts)
    route.fetch.assert_awaited_once_with(max_redirects=0, timeout=6000)
    route.fulfill.assert_not_called()
    response.dispose.assert_awaited_once()
    response.status = 200
    await forward(route, hosts)
    route.fulfill.assert_awaited_once_with(response=response)

    page = SimpleNamespace(url="about:blank", title=AsyncMock(return_value="Test"),
                           goto=AsyncMock(), evaluate=AsyncMock(return_value="50 60 button Test"), screenshot=AsyncMock(return_value=b"JPEG"),
                           keyboard=AsyncMock(), mouse=AsyncMock())
    ctx = SimpleNamespace(close=AsyncMock(), route=AsyncMock(), route_web_socket=AsyncMock(),
                          set_default_timeout=Mock(), new_page=AsyncMock(return_value=page), on=Mock())
    browser = SimpleNamespace(new_context=AsyncMock(return_value=ctx))
    session = Session(browser, hosts)
    async def send(event, **kwargs):
        return await session.action(dict(event=event, hosts=hosts, **kwargs))
    page.url = "https://docs.intra"
    await send("open", text=page.url)
    assert not browser.new_context.call_args.kwargs["offline"]
    page.url = "about:blank"
    await send("html", text="<input>")
    ctx.close.assert_awaited_once()
    assert browser.new_context.call_args.kwargs["offline"]
    assert browser.new_context.call_args.kwargs["service_workers"] == "block"
    await send("click", x=1, y=2)
    await send("type", text="输入")
    await send("press", text="Enter")
    await send("scroll", x=0, y=100)
    result = await send("screenshot")
    assert result == {"image":"SlBFRw==", "title":"Test", "controls":"50 60 button Test"}
    assert browser.new_context.await_count == 2
    page.keyboard.insert_text.assert_awaited_once_with("输入")
    page.keyboard.press.assert_awaited_once_with("Enter")
    page.mouse.wheel.assert_awaited_once_with(0, 100)
    page.mouse.click.assert_awaited_once_with(1, 2)

asyncio.run(check())
`
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, "-I", "-B", "-c", source)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("browser driver: %s %v", out, err)
	}
}

// Run only on a dedicated, preconfigured gateway with the browser image loaded.
func TestBrowserContainer(t *testing.T) {
	image := os.Getenv("LUMO_TEST_BROWSER_IMAGE")
	if image == "" {
		t.Skip("set LUMO_TEST_BROWSER_IMAGE on a sandbox gateway")
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	id := "lumo-sb-" + hex.EncodeToString(nonce[:])
	d := Docker{Gateway: "browser-test-" + hex.EncodeToString(nonce[:])}
	p := Profile{Language: "browser", Network: "none", Image: image, CPUs: 2, MemoryMB: 1024, Pids: 256, WorkMB: 128}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	if err := d.Create(ctx, id, p); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := d.Remove(cleanup, id); err != nil {
			t.Error(err)
		}
	}()
	for _, r := range []Request{
		{Event: "html", Text: browserText(`<input style="position:fixed;left:0;top:0;width:100px;height:40px" oninput="document.title=this.value">`)},
		{Event: "click", X: 10, Y: 10}, {Event: "type", Text: browserText("persistent")}, {Event: "screenshot"},
	} {
		result, err := browserAction(ctx, d, p, id, r)
		if err != nil {
			t.Fatalf("browser %s: %v", r.Event, err)
		}
		if r.Event == "screenshot" && result.(browserFrame).Title != "persistent" {
			t.Fatal("session state lost")
		}
	}
}
