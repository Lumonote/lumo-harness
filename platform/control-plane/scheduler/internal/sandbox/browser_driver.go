package sandbox

// A single Playwright process owns one page for this resident. Docker exec
// clients communicate over a private Unix socket in the container's tmpfs.
// Playwright launches Chromium over pipes. There is no debugging listener.
const browserDriver = `
import asyncio
import base64
import json
import os
import socket
import sys
from urllib.parse import urlsplit

SOCKET = "/tmp/lumo-browser.sock"
LIMIT = 320 * 1024

def allowed(url, hosts):
    if not hosts or "\\" in url or any(ord(c) <= 32 for c in url):
        return False
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return False
        standard = 443 if parsed.scheme == "https" else 80
        port = standard if parsed.port is None else parsed.port
        host = parsed.hostname
        authority = host + ":" + str(port)
        if parsed.netloc.lower() not in (host, authority):
            return False
        return authority in hosts or (port == standard and host in hosts)
    except ValueError:
        return False

async def forward(route, hosts):
    # Chromium has no direct route. Playwright's request client is the only
    # upstream, and never follows a redirect on behalf of an allowed origin.
    if not allowed(route.request.url, hosts):
        await route.abort("blockedbyclient")
        return
    response = None
    try:
        response = await route.fetch(max_redirects=0, timeout=6000)
        if 300 <= response.status < 400:
            await route.abort("blockedbyclient")
        else:
            await route.fulfill(response=response)
    except Exception:
        await route.abort("failed")
    finally:
        if response:
            await response.dispose()

class Session:
    def __init__(self, browser, hosts):
        self.browser = browser
        self.hosts = hosts
        self.context = None
        self.online = False

    async def reset(self, online):
        if self.context:
            await self.context.close()
        self.online = online
        hosts = self.hosts if online else ()
        self.context = await self.browser.new_context(
            viewport={"width": 1024, "height": 640}, device_scale_factor=1,
            accept_downloads=False, service_workers="block", offline=not online)
        self.context.set_default_timeout(6000)
        async def intercept(route):
            await forward(route, hosts)

        async def block_socket(ws):
            await ws.close()

        async def close_popup(popup):
            await popup.close()

        await self.context.route("**/*", intercept)
        await self.context.route_web_socket("**/*", block_socket)
        self.page = await self.context.new_page()
        self.context.on("page", close_popup)

    async def action(self, event):
        if tuple(event.get("hosts", ())) != self.hosts:
            raise ValueError()
        action = event["event"]
        text = event.get("text", "")
        if action == "open" and not allowed(text, self.hosts):
            raise ValueError()
        if self.context is None or action == "html" or (action == "open" and not self.online):
            await self.reset(action == "open")
        page = self.page
        if action == "html":
            # A new offline, opaque origin never inherits an intranet
            # document's authority, cookies, cache or local storage.
            encoded = base64.b64encode(text.encode("utf-8")).decode("ascii")
            await page.goto("data:text/html;charset=utf-8;base64," + encoded, wait_until="domcontentloaded")
        elif action == "open":
            await page.goto(text, wait_until="domcontentloaded")
        elif action == "click":
            await page.mouse.click(event["x"], event["y"])
        elif action == "scroll":
            await page.mouse.wheel(event["x"], event["y"])
        elif action == "type":
            await page.keyboard.insert_text(text)
        elif action == "press":
            await page.keyboard.press(text)
        elif action != "screenshot":
            raise ValueError()
        await asyncio.sleep(0.10)
        url = page.url
        if self.online:
            if not allowed(url, self.hosts):
                raise ValueError()
        elif url != "about:blank" and not url.startswith("data:text/html;charset=utf-8;base64,"):
            raise ValueError()
        title = " ".join((await page.title()).split())[:160]
        # Supply text-only models with visible target centers, never form values,
        # cookies, hrefs or DOM source. The page and these hints remain untrusted.
        controls = await page.evaluate(r"""() => {
            const lines = [];
            const elements = document.querySelectorAll('button,a[href],input,textarea,select,[role=button],[role=link]');
            for (let i = 0; i < Math.min(256, elements.length) && lines.length < 24; i++) {
                const node = elements[i];
                const rect = node.getBoundingClientRect();
                const x = Math.floor(rect.x + rect.width / 2);
                const y = Math.floor(rect.y + rect.height / 2);
                if (!rect.width || !rect.height || x < 0 || x >= 1024 || y < 0 || y >= 640 ||
                    node.disabled || !node.contains(document.elementFromPoint(x, y)) ||
                    getComputedStyle(node).opacity === "0") continue;
                const label = node.getAttribute("aria-label") || node.getAttribute("placeholder") ||
                    (node.matches("input,textarea,select") || node.isContentEditable ? "" : node.innerText);
                lines.push([x, y, node.localName, (label || "").replace(/\s+/g, " ").trim().slice(0, 48)].join(" "));
            }
            return lines.join("\n");
        }""")
        if not isinstance(controls, str):
            controls = ""
        controls = controls.encode("utf-8", "replace")[:4096].decode("utf-8", "ignore")
        for quality in (60, 35, 15):
            image = await page.screenshot(type="jpeg", quality=quality)
            frame = {"image": base64.b64encode(image).decode("ascii"), "title": title}
            if controls:
                frame["controls"] = controls
            if len(json.dumps(frame)) <= LIMIT:
                return frame
        raise ValueError()

async def serve(listener, hosts):
    from playwright.async_api import async_playwright
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            headless=True, chromium_sandbox=True, args=[
                "--disable-dev-shm-usage", "--disable-background-networking",
                "--disable-quic", "--disable-extensions",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>",
                "--host-resolver-rules=MAP * ~NOTFOUND"])
        session = Session(browser, hosts)
        lock = asyncio.Lock()

        async def handle(reader, writer):
            try:
                request = json.loads(await reader.readuntil(b"\n"))
                async with lock:
                    frame = await asyncio.wait_for(session.action(request), 25)
                writer.write(json.dumps(frame).encode("ascii"))
                await writer.drain()
            except Exception:
                # Never forward page content, URLs or browser diagnostics.
                pass
            finally:
                writer.close()

        async with await asyncio.start_unix_server(handle, sock=listener, limit=LIMIT) as server:
            await server.serve_forever()

def client():
    payload = sys.stdin.buffer.read(LIMIT + 1)
    if len(payload) > LIMIT:
        sys.exit(1)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(60)
        try:
            conn.connect(SOCKET)
        except FileNotFoundError:
            os.umask(0o077)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
                listener.bind(SOCKET)
                listener.listen(1)
                if os.fork() == 0:
                    conn.close()
                    os.setsid()
                    with open(os.devnull, "r+b", buffering=0) as null:
                        for fd in (0, 1, 2):
                            os.dup2(null.fileno(), fd)
                    os.environ.update(HOME="/tmp", TMPDIR="/tmp")
                    asyncio.run(serve(listener, tuple(json.loads(payload).get("hosts", ()))))
                    os._exit(0)
            conn.connect(SOCKET)
        conn.sendall(payload + b"\n")
        with conn.makefile("rb") as stream:
            reply = stream.read(LIMIT + 1)
        if not reply or len(reply) > LIMIT:
            sys.exit(1)
        sys.stdout.buffer.write(reply)

if __name__ == "__main__":
    client()
`
