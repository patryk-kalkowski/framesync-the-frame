#!/usr/bin/env python3
"""Local API for Samsung Frame synchronization."""

import importlib.util
import json
import re
import sys
import time
import os
import subprocess
import threading
from collections import deque
from urllib.parse import urlsplit, parse_qs
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent.parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))
from web_backend import dashboard

ROOT_DIR = SRC_DIR.parent
STATUS_FILE = Path(os.environ.get("FRAME_SYNC_STATUS", str(ROOT_DIR / "status.json")))
LOG_FILE = Path(os.environ.get("FRAME_SYNC_LOG", str(STATUS_FILE.parent / "sync.log")))
MAX_LOG_BYTES = 262144
LOG_LINE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:[+-]\d{2}:?\d{2})?)\s*\|\s*(DEBUG|INFO|WARNING|ERROR|CRITICAL)\s*\|\s*(.*)$")
HOST = os.environ.get("FRAME_SYNC_HOST", "127.0.0.1")
PORT = 8765


def _parse_frame_ancestors(raw: str) -> str:
    tokens = [t.strip() for t in re.split(r"[,\s]+", raw.strip()) if t.strip()]
    if not tokens:
        return "'none'"
    valid = []
    for origin in tokens:
        parsed = urlsplit(origin)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.netloc
            or parsed.username
            or parsed.password
            or parsed.path not in ("", "/")
            or parsed.query
            or parsed.fragment
            or any(c in origin for c in (";", "'", '"'))
        ):
            raise ValueError(f"Invalid FRAME_SYNC_ALLOWED_FRAME_ORIGINS entry: {origin!r}")
        valid.append(f"{parsed.scheme}://{parsed.netloc}")
    return " ".join(valid)


FRAME_ANCESTORS = _parse_frame_ancestors(os.environ.get("FRAME_SYNC_ALLOWED_FRAME_ORIGINS", ""))
CSP_HEADER = (
    "default-src 'self'; img-src 'self' blob:; style-src 'self'; "
    f"script-src 'self'; frame-ancestors {FRAME_ANCESTORS}"
)
SYNC_UNIT = "frame-sync.service"
SLIDESHOW_COMMAND = [
    sys.executable,
    str(SRC_DIR / "tv" / "slideshow.py"),
    "start",
]

run_lock = threading.Lock()
log_lock = threading.Lock()


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def read_status():
    if STATUS_FILE.is_file():
        try:
            data = json.loads(STATUS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {
        "running": False,
        "last_result": "never",
        "last_run": None,
        "finished_at": None,
        "message": "Synchronization has not run yet",
    }


def write_status(data):
    temp = STATUS_FILE.with_suffix(".api.tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(temp, 0o600)
    os.replace(temp, STATUS_FILE)


def append_log(line):
    text = (line or "").rstrip("\r\n")
    if not text.strip():
        return
    with log_lock:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as fh:
            fh.write(text + "\n")
        try:
            if LOG_FILE.stat().st_size > MAX_LOG_BYTES:
                data = LOG_FILE.read_bytes()
                keep = data[-(MAX_LOG_BYTES * 3 // 4):]
                nl = keep.find(b"\n")
                if nl != -1:
                    keep = keep[nl + 1:]
                temp = LOG_FILE.with_suffix(".log.tmp")
                temp.write_bytes(keep)
                os.chmod(temp, 0o600)
                os.replace(temp, LOG_FILE)
        except OSError:
            pass


def read_logs(limit=300):
    limit = max(1, min(int(limit), 1000))
    with log_lock:
        if not LOG_FILE.is_file():
            return {"entries": [], "total": 0}
        raw_lines = LOG_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
    total = len(raw_lines)
    entries = []
    for raw in raw_lines[-limit:]:
        m = LOG_LINE_RE.match(raw)
        if m:
            entries.append({"timestamp": m.group(1), "level": m.group(2), "message": m.group(3), "raw": raw})
        else:
            entries.append({"timestamp": None, "level": "INFO", "message": raw, "raw": raw})
    return {"entries": entries, "total": total}


def run_sync(display):
    try:
        current = read_status()
        current.update({
            "running": True,
            "last_result": "running",
            "last_run": now(),
            "started_at": now(),
            "finished_at": None,
            "message": "Uruchamianie synchronizacji",
            "display_requested": display,
            "display_result": None,
        })
        write_status(current)
        append_log(f"{now()} | INFO | Starting synchronization (display={display})")

        env = dict(os.environ, PYTHONUNBUFFERED="1")
        proc = subprocess.Popen(
            [sys.executable, str(SRC_DIR / "sync" / "frame_sync.py")],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
        )
        timed_out = threading.Event()
        timer = threading.Timer(1800, lambda: (timed_out.set(), proc.kill()))
        timer.daemon = True
        timer.start()
        tail = deque(maxlen=40)
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    cleaned = line.rstrip("\r\n")
                    if cleaned:
                        tail.append(cleaned)
                        append_log(cleaned)
            returncode = proc.wait()
        finally:
            timer.cancel()

        if timed_out.is_set():
            raise subprocess.TimeoutExpired("frame_sync.py", 1800)

        status = read_status()

        if returncode != 0:
            concise_err = status.get("message") or (tail[-1] if tail else "") or f"Exit code {returncode}"
            if concise_err.startswith("RuntimeError: "):
                concise_err = concise_err[len("RuntimeError: "):]
            append_log(f"{now()} | ERROR | Synchronization exited with code {returncode}")
            status.update({
                "running": False,
                "last_result": status.get("last_result") if status.get("last_result") in ("error", "partial_failure") else "error",
                "finished_at": now(),
                "message": concise_err,
                "error": status.get("error") or (tail[-1] if tail else concise_err),
            })
            write_status(status)
            return

        if status.get("last_result") == "success":
            try:
                tv_snap = dashboard.refresh_tv()
                append_log(f"{now()} | INFO | Verified TV collection ({tv_snap.get('tv_count', 0)} photos)")
            except Exception as exc:
                append_log(f"{now()} | WARNING | Post-sync TV verification failed: {exc}")

        # A slideshow is deliberately started only for the explicit display=true request.
        # Never invoke this for the ordinary background sync.
        if display and status.get("last_result") == "success":
            sync_message = status.get("message", "Synchronization complete")
            status['running'] = True
            status['last_result'] = 'running'
            status['phase'] = 'slideshow'
            status['message'] = 'Starting Art Mode slideshow...'
            write_status(status)
            append_log(f"{now()} | INFO | Starting Art Mode slideshow...")
            slideshow = subprocess.run(
                SLIDESHOW_COMMAND,
                capture_output=True,
                text=True,
                timeout=120,
            )
            for out_line in ((slideshow.stdout or "") + "\n" + (slideshow.stderr or "")).splitlines():
                if out_line.strip():
                    append_log(f"{now()} | {'INFO' if slideshow.returncode == 0 else 'ERROR'} | [slideshow] {out_line.strip()}")
            status["display_result"] = "success" if slideshow.returncode == 0 else "error"
            if slideshow.returncode == 0:
                status['last_result'] = 'success'
                status["message"] = sync_message + ". Art Mode slideshow started."
            else:
                status["last_result"] = "partial_failure"
                status["message"] = (
                    sync_message
                    + ". Sync succeeded, but starting Art Mode failed: "
                    + (slideshow.stderr.strip() or slideshow.stdout.strip() or "unknown error")
                )
                status["error"] = slideshow.stderr.strip() or slideshow.stdout.strip()
        elif display and status.get("last_result") != "success":
            status["display_result"] = "skipped_sync_error"

        status["running"] = False
        status['phase'] = 'finished'
        status["display_requested"] = display
        status["finished_at"] = status.get("finished_at") or now()
        write_status(status)
        append_log(f"{now()} | INFO | Synchronization finished ({status.get('last_result')})")

    except subprocess.TimeoutExpired:
        append_log(f"{now()} | ERROR | Synchronization timed out after 30 minutes")
        status = read_status()
        status.update({
            "running": False,
            "last_result": "error",
            "finished_at": now(),
            "message": "Przekroczono limit czasu synchronizacji (30 minut)",
            "error": "timeout",
        })
        write_status(status)
    except Exception as exc:
        append_log(f"{now()} | ERROR | Sync API error: {exc}")
        status = read_status()
        status.update({
            "running": False,
            "last_result": "error",
            "finished_at": now(),
            "message": f"Synchronization API error: {exc}",
            "error": str(exc),
        })
        write_status(status)
    finally:
        run_lock.release()


class Handler(BaseHTTPRequestHandler):
    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, content, mime):
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', CSP_HEADER)
        self.end_headers(); self.wfile.write(content)

    def do_GET(self):
        path = urlsplit(self.path).path
        static = {'/': ('index.html','text/html; charset=utf-8'), '/app.js': ('app.js','text/javascript; charset=utf-8'), '/style.css': ('style.css','text/css; charset=utf-8')}
        if path in static:
            name,mime=static[path]; return self.send_bytes((ROOT_DIR/'web'/name).read_bytes(),mime)
        if path == '/logo.svg':
            logo_path = ROOT_DIR / 'web' / 'logo.svg'
            if logo_path.is_file():
                return self.send_bytes(logo_path.read_bytes(), 'image/svg+xml; charset=utf-8')
        if path == '/favicon.svg':
            logo_path = ROOT_DIR / 'web' / 'logo.svg'
            if logo_path.is_file():
                white_svg = (
                    logo_path.read_text(encoding='utf-8')
                    .replace('viewBox="0 0 256 256"', 'viewBox="20 44 216 168"')
                    .replace('fill:#000000', 'fill:#ffffff')
                    .replace('stroke="#000"', 'stroke="#ffffff"')
                ).encode('utf-8')
                return self.send_bytes(white_svg, 'image/svg+xml; charset=utf-8')
            svg = (
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
                '<rect x="3" y="4" width="18" height="14" rx="2"/><rect x="6.5" y="7.5" width="11" height="7" rx="1"/><path d="M9 21h6"/>'
                '</svg>'
            ).encode('utf-8')
            return self.send_bytes(svg, 'image/svg+xml; charset=utf-8')
        if path == '/favicon.ico':
            self.send_response(204)
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            return
        try:
            if path == '/settings': return self.send_json(200,dashboard.settings())
            if path == '/gallery': return self.send_json(200,dashboard.gallery())
            if path == '/logs':
                limit = parse_qs(urlsplit(self.path).query).get('limit', ['300'])[0]
                return self.send_json(200, read_logs(limit))
            if path == '/thumbnail':
                q = parse_qs(urlsplit(self.path).query)
                return self.send_bytes(dashboard.thumbnail(q.get('name',[''])[0], q.get('size',['thumb'])[0]),'image/jpeg')
        except FileNotFoundError: return self.send_json(404,{'error':'File unavailable'})
        except Exception as exc: return self.send_json(400,{'error':str(exc)})
        if path != "/status":
            return self.send_json(404, {"error": "Not found"})
        status = read_status()
        if run_lock.locked():
            status['running'] = True
            status['last_result'] = 'running'
        else:
            if status.get("running"):
                status.update(running=False, last_result="error", message="Previous run interrupted")
        return self.send_json(200, status)

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == '/gallery/upload':
            if not run_lock.acquire(blocking=False): return self.send_json(409,{'error':'Synchronization or TV check in progress'})
            try:
                n=int(self.headers.get('Content-Length','0'))
                if not 0<n<=31*1024*1024: raise ValueError('Invalid upload size')
                name=parse_qs(urlsplit(self.path).query).get('name',[''])[0]
                res=dashboard.upload_photo(name, self.rfile.read(n))
                append_log(f"{now()} | INFO | Uploaded local photo: {res['uploaded']}")
                return self.send_json(200, res)
            except Exception as exc:
                append_log(f"{now()} | ERROR | Upload failed: {exc}")
                return self.send_json(400,{'error':str(exc)})
            finally: run_lock.release()
        if path == '/gallery/delete':
            if not run_lock.acquire(blocking=False): return self.send_json(409,{'error':'Synchronization or TV check in progress'})
            try:
                n=int(self.headers.get('Content-Length','0'))
                if not 0<n<=4096: raise ValueError('Invalid request size')
                payload=json.loads(self.rfile.read(n))
                res=dashboard.delete_photo(payload.get('name',''))
                append_log(f"{now()} | INFO | Removed photo: {res['deleted']} (immich_unfavorited={res['unfavorited']})")
                return self.send_json(200, res)
            except FileNotFoundError: return self.send_json(404,{'error':'File unavailable'})
            except Exception as exc:
                append_log(f"{now()} | ERROR | Delete failed: {exc}")
                return self.send_json(400,{'error':str(exc)})
            finally: run_lock.release()
        if path == '/tv/test':
            try:
                n=int(self.headers.get('Content-Length','0'))
                if not 0<=n<=8192: raise ValueError('Invalid request size')
                payload=json.loads(self.rfile.read(n) or b'{}')
                res=dashboard.test_tv(payload)
                append_log(f"{now()} | INFO | TV connection test OK ({res.get('ip')}, artmode={res.get('artmode')})")
                return self.send_json(200, res)
            except Exception as exc:
                append_log(f"{now()} | WARNING | TV connection test failed: {exc}")
                return self.send_json(400,{'error':str(exc)})
        if path == '/immich/test':
            try:
                n=int(self.headers.get('Content-Length','0'))
                if not 0<=n<=8192: raise ValueError('Invalid request size')
                payload=json.loads(self.rfile.read(n) or b'{}')
                res=dashboard.test_immich(payload)
                append_log(f"{now()} | INFO | Immich connection test OK ({res.get('user')}, favorites={res.get('favorites_count')})")
                return self.send_json(200, res)
            except Exception as exc:
                append_log(f"{now()} | WARNING | Immich connection test failed: {exc}")
                return self.send_json(400,{'error':str(exc)})
        if path == '/logs/clear':
            try:
                if LOG_FILE.exists():
                    LOG_FILE.write_text('', encoding='utf-8')
                return self.send_json(200, {'cleared': True})
            except Exception as exc:
                return self.send_json(500, {'error': str(exc)})
        if path in ('/settings','/gallery/refresh','/tv/clear'):
            if not run_lock.acquire(blocking=False): return self.send_json(409,{'error':'Synchronization or TV check in progress'})
            try:
                if path == '/tv/clear':
                    res = dashboard.clear_tv()
                    append_log(f"{now()} | WARNING | Deleted {res['deleted']} artwork(s) from TV (remaining={res['remaining']})")
                    return self.send_json(200, res)
                if self.path == '/gallery/refresh':
                    res = dashboard.refresh_tv()
                    append_log(f"{now()} | INFO | TV collection checked: {res.get('tv_count', 0)} artwork(s) on TV")
                    return self.send_json(200, res)
                n=int(self.headers.get('Content-Length','0'))
                if not 0<n<=32768: raise ValueError('Invalid request size')
                payload=json.loads(self.rfile.read(n)); dashboard.save_settings(payload)
                append_log(f"{now()} | INFO | Configuration saved via web dashboard")
                return self.send_json(200,{'saved':True})
            except Exception as exc:
                append_log(f"{now()} | ERROR | {self.path} failed: {exc}")
                return self.send_json(400,{'error':str(exc)})
            finally: run_lock.release()
        if self.path != "/sync":
            return self.send_json(404, {"error": "Not found"})

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 <= length <= 4096:
                raise ValueError("Invalid length")
            payload = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(payload, dict):
                raise ValueError("Expected object")
        except Exception:
            return self.send_json(400, {"error": "Invalid JSON"})

        display_value = payload.get("display", False)
        if not isinstance(display_value, bool):
            return self.send_json(400, {"error": "'display' must be true or false"})
        display = display_value


        if not run_lock.acquire(blocking=False):
            return self.send_json(409, {"error": "Synchronization already in progress"})

        try:
            thread = threading.Thread(target=run_sync, args=(display,), daemon=True)
            thread.start()
        except Exception:
            run_lock.release()
            raise

        return self.send_json(202, {
            "accepted": True,
            "display": display,
            "message": "Synchronization started",
        })

    def log_message(self, fmt, *args):
        print(f"[{now()}] {fmt % args}")


def scheduler():
    last = time.monotonic()
    while True:
        time.sleep(5)
        try:
            interval = dashboard.interval()
            if interval > 0 and time.monotonic()-last >= interval and run_lock.acquire(blocking=False):
                run_sync(False)
                last = time.monotonic()
        except Exception as exc:
            print(f'Scheduler: {exc}', flush=True)

def ensure_requirements():
    req = ROOT_DIR / "requirements.txt"
    if not req.is_file():
        return
    missing = [m for m in ("PIL", "samsungtvws", "cv2", "numpy", "requests") if importlib.util.find_spec(m) is None]
    if missing:
        print(f"Installing missing dependencies from {req.name}: {', '.join(missing)}", flush=True)
        subprocess.run([sys.executable, "-m", "pip", "install", "-r", str(req)], check=False)


if __name__ == "__main__":
    ensure_requirements()
    STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    if not STATUS_FILE.exists():
        write_status(read_status())
    threading.Thread(target=scheduler, daemon=True).start()
    print(f"FrameSync API listening on {HOST}:{PORT}", flush=True)
    server.serve_forever()
