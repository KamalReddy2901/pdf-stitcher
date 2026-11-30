#!/usr/bin/env python3
"""PDF Stitcher local server: static files plus the optional AI sharpen endpoint.

Usage: python3 server.py [--port N] [--check]     (env PORT also honoured, default 8765)
Standard library only, so it runs on the macOS system Python.

The /api/* endpoints also work for a hosted copy of the page (for example on Cloudflare Pages),
but only for sites you list in the PDFSTITCHER_ORIGINS env var or in ~/.pdfstitcher-origins
(one origin per line, e.g. https://pdf-stitcher.pages.dev). Nothing else may call them.
"""
import argparse
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote

ROOT = os.path.dirname(os.path.realpath(__file__))
AI_DIR = os.path.expanduser(os.environ.get("PDFSTITCHER_AI_DIR", "~/Tools/ai-upscaler"))
WORKER = os.path.join(ROOT, "ai", "worker.py")
MODEL = "realesrgan-x4plus"

MAX_BODY = 40 * 1024 * 1024
ATTEMPTS = 3
ATTEMPT_TIMEOUT = 300       # seconds per worker attempt
STATUS_TTL = 60             # seconds to cache the "can the toolkit load" probe
WORKER_TOO_LARGE = 3        # worker exit code for an oversized input image

ORIGINS_FILE = os.path.expanduser(os.environ.get("PDFSTITCHER_ORIGINS_FILE", "~/.pdfstitcher-origins"))
# An origin is scheme://host[:port], no path, no wildcards. https for real sites; plain http only for loopback dev hosts.
ORIGIN_RE = re.compile(r"^(?:https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?"
                       r"|http://(?:localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?$")
CORS_HEADERS = {"content-type", "cache-control", "pragma"}
STATIC_FILES = {"index.html", "app.css", "app.js"}
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".txt": "text/plain; charset=utf-8",
}
NO_STORE_TYPES = (".html", ".css", ".js", ".mjs")

# --- AI availability -------------------------------------------------------

_status_lock = threading.Lock()
_status_cache = (0.0, None)          # (checked at, (ok, reason))
_gpu_lock = threading.Lock()         # one upscale at a time
_inflight = 0                        # enhance requests running or waiting
_inflight_lock = threading.Lock()
_current_proc = None                 # worker process, so shutdown can kill it
_cancel_at = 0.0                     # jobs that started before this moment are abandoned (Stop pressed)
_spawn_lock = threading.Lock()       # makes "check _stopping, then spawn" atomic against shutdown
_stopping = False


_origins_cache = (None, frozenset())      # (signature of env + file, trusted origins)


def trusted_origins():
    """Websites allowed to call /api/* besides this server itself. Re-read whenever the file changes."""
    global _origins_cache
    env = os.environ.get("PDFSTITCHER_ORIGINS", "")
    try:
        st = os.stat(ORIGINS_FILE)
        sig = (env, st.st_mtime_ns, st.st_size)
    except OSError:
        sig = (env, None, None)
    if _origins_cache[0] != sig:
        text = env
        if sig[1] is not None:
            try:
                with open(ORIGINS_FILE, encoding="utf-8") as f:
                    text += "\n" + f.read(65536)
            except (OSError, UnicodeDecodeError):
                pass
        found = set()
        for tok in re.split(r"[\s,]+", re.sub(r"#[^\n]*", "", text)):
            tok = tok.strip().rstrip("/")
            if tok and ORIGIN_RE.match(tok):
                found.add(tok)
        _origins_cache = (sig, frozenset(found))
    return _origins_cache[1]


def ai_python():
    return os.path.join(AI_DIR, "venv", "bin", "python")


def probe_ai():
    if not os.path.exists(ai_python()):
        return False, "AI toolkit not found at %s" % AI_DIR
    try:
        r = subprocess.run([ai_python(), "-c", "import realesrgan_ncnn_py"],
                           capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, "AI toolkit is installed but could not load: %s" % exc
    if r.returncode != 0:
        lines = [l for l in r.stderr.strip().splitlines() if l.strip()]
        return False, "AI toolkit is installed but could not load: %s" % (lines[-1] if lines else "unknown error")
    return True, None


def ai_status():
    """Cached (ok, reason). Only one probe runs at a time; others reuse its result."""
    global _status_cache
    with _status_lock:
        checked, result = _status_cache
        if result is None or time.time() - checked > STATUS_TTL:
            result = probe_ai()
            _status_cache = (time.time(), result)
        return result


def status_payload():
    ok, reason = ai_status()
    return {"ai": ok, "reason": reason, "model": MODEL, "busy": _inflight > 0}


# --- image enhancement -----------------------------------------------------

def sniff_image(data):
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    return None


def last_error_line(stderr):
    """Last meaningful stderr line (the upscaler also prints progress percentages)."""
    lines = [l.strip() for l in re.split(r"[\r\n]+", stderr) if l.strip()]
    useful = [l for l in lines if not re.fullmatch(r"[\d.]+%", l)]
    return ((useful or lines or ["no error output"])[-1])[:300]


def run_worker(src, dst, longest, quality):
    """One fresh process per image (several in one process crashed). -> (rc, stderr)."""
    global _current_proc
    with _spawn_lock:
        if _stopping:
            return -1, "server is shutting down"
        proc = subprocess.Popen([ai_python(), WORKER, src, dst, str(longest), str(quality)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
                                start_new_session=True, cwd=os.path.dirname(src))
        _current_proc = proc
    try:
        _, err = proc.communicate(timeout=ATTEMPT_TIMEOUT)
        return proc.returncode, err
    except subprocess.TimeoutExpired:
        kill_group(proc)
        proc.communicate()
        return -1, "timed out after %d s" % ATTEMPT_TIMEOUT
    finally:
        _current_proc = None


def kill_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def cancel_jobs():
    """Stop pressed in the browser: kill the running worker and drop queued/retrying jobs."""
    global _cancel_at
    with _spawn_lock:
        _cancel_at = time.monotonic()
        if _current_proc is not None:
            kill_group(_current_proc)


def stop_workers():
    """Kill the running worker and stop retries from starting new ones."""
    global _stopping
    with _spawn_lock:
        _stopping = True
        if _current_proc is not None:
            kill_group(_current_proc)


def enhance(data, kind, longest, quality):
    """-> (http status, jpeg bytes or error message)."""
    global _inflight
    entered = time.monotonic()
    with _inflight_lock:
        _inflight += 1
    try:
        with _gpu_lock, tempfile.TemporaryDirectory(prefix="pdfstitcher-") as tmp:
            if entered <= _cancel_at:
                return 499, "cancelled"
            src, dst = os.path.join(tmp, "in." + kind), os.path.join(tmp, "out.jpg")
            with open(src, "wb") as f:
                f.write(data)
            last = ""
            for _ in range(ATTEMPTS):
                rc, err = run_worker(src, dst, longest, quality)
                if entered <= _cancel_at:
                    return 499, "cancelled"
                if rc == 0 and os.path.exists(dst):
                    with open(dst, "rb") as f:
                        return 200, f.read()
                if rc == WORKER_TOO_LARGE:
                    return 400, last_error_line(err)
                if _stopping:
                    return 503, "server is shutting down"
                last = last_error_line(err)
            return 502, "AI sharpen failed after %d attempts: %s" % (ATTEMPTS, last)
    finally:
        with _inflight_lock:
            _inflight -= 1


# --- HTTP ------------------------------------------------------------------

def resolve_static(raw_path):
    """Map a request path onto an allowlisted file under ROOT, or None."""
    path = unquote(raw_path.split("?", 1)[0].split("#", 1)[0])
    if not path.startswith("/") or "\x00" in path or "\\" in path:
        return None
    if path == "/":
        parts = ["index.html"]
    else:
        parts = path[1:].split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return None
    if not (len(parts) == 1 and parts[0] in STATIC_FILES) and not (parts[0] == "lib" and len(parts) > 1):
        return None
    full = os.path.realpath(os.path.join(ROOT, *parts))
    if not full.startswith(ROOT + os.sep) or not os.path.isfile(full):
        return None
    return full


class Handler(BaseHTTPRequestHandler):
    server_version = "PDFStitcher"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    cors_origin = None
    timeout = 60  # a stalled client frees its thread instead of holding it forever

    def log_message(self, fmt, *args):
        pass  # only errors are logged, via fail()

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            pass  # client went away

    # responses

    def reply(self, code, body=b"", ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        hdrs = dict(extra or {})
        if self.cors_origin:                      # a trusted website made this request: let it read the answer
            hdrs["Access-Control-Allow-Origin"] = self.cors_origin
            hdrs.setdefault("Vary", "Origin")
        for k, v in hdrs.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def fail(self, code, message, close=False):
        if code >= 500:
            sys.stderr.write("%d %s %s: %s\n" % (code, self.command, self.path, message))
        self.close_connection = self.close_connection or close
        self.reply(code, json.dumps({"error": message}).encode(),
                   extra={"Connection": "close"} if close else None)

    # request checks

    def allowed_origins(self):
        port = self.server.server_address[1]
        return ["localhost:%d" % port, "127.0.0.1:%d" % port]

    def api_origin_ok(self):
        """Browsers send Origin on cross-site requests. Only this server and trusted sites may use /api/*."""
        origin = self.headers.get("Origin")
        if origin is None:
            return True                           # same-origin GET, curl, other local programs
        if origin in ["http://" + h for h in self.allowed_origins()] or origin in trusted_origins():
            self.cors_origin = origin
            return True
        self.fail(403, "forbidden origin", close=True)
        return False

    def host_ok(self):
        self.cors_origin = None                   # connections are reused, so reset per request
        if self.headers.get("Host") in self.allowed_origins():
            return True
        self.fail(403, "forbidden host", close=True)
        return False

    # verbs

    def do_GET(self):
        if not self.host_ok():
            return
        route = self.path.split("?", 1)[0]
        if route == "/api/status":
            if not self.api_origin_ok():
                return
            return self.reply(200, json.dumps(status_payload()).encode(),
                              extra={"Cache-Control": "no-store"})
        full = resolve_static(self.path)
        if full is None:
            return self.fail(404, "not found")
        ext = os.path.splitext(full)[1].lower()
        try:
            with open(full, "rb") as f:
                body = f.read()
        except OSError:
            return self.fail(404, "not found")
        extra = {"Cache-Control": "no-store"} if ext in NO_STORE_TYPES else None
        self.reply(200, body, CONTENT_TYPES.get(ext, "application/octet-stream"), extra)

    do_HEAD = do_GET

    def do_OPTIONS(self):
        """CORS preflight, answered only for trusted sites and the exact request they are about to make."""
        if not self.host_ok():
            return
        route = self.path.split("?", 1)[0]
        method = (self.headers.get("Access-Control-Request-Method") or "").upper()
        want = {"/api/status": "GET", "/api/enhance": "POST", "/api/cancel": "POST"}.get(route)
        if want is None or method != want or self.headers.get("Origin") is None:
            return self.fail(405, "method not allowed")
        if not self.api_origin_ok():
            return
        asked = [h.strip().lower() for h in (self.headers.get("Access-Control-Request-Headers") or "").split(",") if h.strip()]
        if any(h not in CORS_HEADERS for h in asked):
            return self.fail(403, "header not allowed", close=True)
        extra = {"Access-Control-Allow-Methods": want, "Access-Control-Max-Age": "600",
                 "Vary": "Origin, Access-Control-Request-Headers, Access-Control-Request-Method"}
        if asked:
            extra["Access-Control-Allow-Headers"] = ", ".join(asked)
        if (self.headers.get("Access-Control-Request-Private-Network") or "").lower() == "true":
            extra["Access-Control-Allow-Private-Network"] = "true"   # older Chrome; harmless otherwise
        self.reply(200, b"", extra=extra)

    def do_POST(self):
        if not self.host_ok():
            return
        route = self.path.split("?", 1)[0]
        if route not in ("/api/enhance", "/api/cancel"):
            return self.fail(404, "not found", close=True)
        if not self.api_origin_ok():
            return
        if route == "/api/cancel":
            cancel_jobs()
            return self.reply(200, b'{"ok": true}', extra={"Cache-Control": "no-store"})
        if not (self.headers.get("Content-Type") or "").lower().startswith("image/"):
            return self.fail(415, "body must be an image", close=True)
        try:
            length = int(self.headers.get("Content-Length", ""))
            if length < 0:
                raise ValueError
        except ValueError:
            return self.fail(411, "Content-Length required", close=True)
        if length > MAX_BODY:
            return self.fail(413, "image is larger than 40 MB", close=True)
        try:
            query = parse_qs(self.path.partition("?")[2])
            longest = min(6000, max(800, int(query.get("max", ["2800"])[0])))
            quality = min(98, max(60, int(query.get("q", ["92"])[0])))
        except ValueError:
            return self.fail(400, "max and q must be integers", close=True)

        data = self.rfile.read(length)
        if len(data) != length:
            return self.fail(400, "incomplete body", close=True)
        kind = sniff_image(data)
        if kind is None:
            return self.fail(400, "body is not a JPEG or PNG image")
        if not ai_status()[0]:
            return self.fail(503, ai_status()[1])

        code, result = enhance(data, kind, longest, quality)
        if code == 200:
            self.reply(200, result, "image/jpeg", {"Cache-Control": "no-store"})
        else:
            self.fail(code, result)


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            super().handle_error(request, client_address)


def main():
    ap = argparse.ArgumentParser(description="PDF Stitcher local server")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8765")))
    ap.add_argument("--check", action="store_true", help="print AI status JSON and exit")
    args = ap.parse_args()

    if args.check:
        print(json.dumps(status_payload()))
        return 0

    try:
        httpd = Server(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        print("PDF Stitcher: cannot listen on 127.0.0.1:%d (%s)" % (args.port, exc.strerror or exc),
              file=sys.stderr)
        return 1

    def stop(signum, frame):
        # shutdown() blocks until serve_forever exits, so it cannot run on this thread
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        httpd.serve_forever(poll_interval=0.1)
    finally:
        stop_workers()
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
