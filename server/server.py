"""
Empties Management System - web server.

Serves the front end (../frontend) and a small JSON API under /api.
Python 3.8+ standard library only: no pip install needed.

Run:  python server.py                 (http://localhost:8000)
      python server.py --port 8080 --host 0.0.0.0
Other PCs on the plant network open  http://<this-pc-ip>:8000
"""
import argparse
import datetime as dt
import glob
import json
import mimetypes
import os
import re
import sys
import threading
import time
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from store import Problem, Store, now, today  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND = os.path.join(ROOT, "frontend")
COOKIE = "ems_sid"
MAX_BODY = 1_000_000
STORE = None  # set in main()
SECURE_COOKIES = os.environ.get("EMS_SECURE_COOKIES", "").lower() in ("1", "true", "yes")

mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/javascript", ".js")


def route_table():
    """(method, regex, handler, needs_login). Handlers get (user, body, *url_groups)."""
    S = STORE
    ok = {"ok": True}
    return [
        ("GET", r"/api/state", lambda u, b: S.state(u), True),
        ("GET", r"/api/me", lambda u, b: {"user": S.user_public(u)}, True),
        ("POST", r"/api/me/password", lambda u, b: (S.change_own_password(u, b), ok)[1], True),
        ("POST", r"/api/receipts", lambda u, b: {"no": S.add_receipt(u, b)}, True),
        ("POST", r"/api/challans", lambda u, b: {"no": S.add_challan(u, b)}, True),
        ("POST", r"/api/challans/([A-Za-z0-9-]+)/gate", lambda u, b, no: (S.gate_out(u, no, b), ok)[1], True),
        ("POST", r"/api/washing", lambda u, b: {"id": S.send_washing(u, b)}, True),
        ("POST", r"/api/washing/([A-Za-z0-9-]+)/return", lambda u, b, wid: (S.washing_back(u, wid), ok)[1], True),
        ("POST", r"/api/types", lambda u, b: {"id": S.add_type(u, b)}, True),
        ("POST", r"/api/suppliers", lambda u, b: {"id": S.add_supplier(u, b)}, True),
        ("PUT", r"/api/req", lambda u, b: (S.set_req(u, b), ok)[1], True),
        ("POST", r"/api/users", lambda u, b: (S.add_user(u, b), ok)[1], True),
        ("PATCH", r"/api/users/([a-z0-9._-]+)", lambda u, b, uid: (S.update_user(u, uid, b), ok)[1], True),
    ]


class Handler(BaseHTTPRequestHandler):
    server_version = "EMS"
    sys_version = ""
    routes = None

    # quieter, timestamped log lines
    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s %s\n" % (now().strftime("%Y-%m-%d %H:%M:%S"), self.address_string(), fmt % args))

    # ---------- responses ----------
    def _headers(self, status, ctype, length, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "same-origin")
        if self.is_https():
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def send_json(self, status, obj, extra=None):
        data = json.dumps(obj, ensure_ascii=False).encode()
        h = {"Cache-Control": "no-store"}
        h.update(extra or {})
        self._headers(status, "application/json; charset=utf-8", len(data), h)
        if self.command != "HEAD":
            self.wfile.write(data)

    def token(self):
        c = cookies.SimpleCookie(self.headers.get("Cookie") or "")
        return c[COOKIE].value if COOKIE in c else None

    def is_https(self):
        # Cloud platforms end HTTPS at their load balancer and pass this header on.
        return SECURE_COOKIES or (self.headers.get("X-Forwarded-Proto") or "").lower() == "https"

    def set_cookie(self, value, max_age):
        secure = "; Secure" if self.is_https() else ""
        return {"Set-Cookie": "%s=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d%s" % (COOKIE, value, max_age, secure)}

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise Problem("Request too large.", 413)
        if not n:
            return {}
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            raise Problem("Send JSON.", 415)  # also blocks cross-site form posts
        try:
            b = json.loads(self.rfile.read(n).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise Problem("Bad JSON.")
        if not isinstance(b, dict):
            raise Problem("Bad JSON.")
        return b

    # ---------- dispatch ----------
    def handle_api(self, path):
        try:
            if path == "/api/login" and self.command == "POST":
                b = self.body()
                tok, user = STORE.login(b.get("id"), b.get("pw"))
                return self.send_json(200, {"user": user}, self.set_cookie(tok, 12 * 3600))
            if path == "/api/logout" and self.command == "POST":
                STORE.logout(self.token())
                return self.send_json(200, {"ok": True}, self.set_cookie("", 0))
            for method, rx, fn, need_login in self.routes:
                m = re.fullmatch(rx, path)
                if not m or method != self.command:
                    continue
                user = STORE.user_for(self.token())
                if need_login and not user:
                    return self.send_json(401, {"error": "Please sign in again."})
                b = self.body() if self.command != "GET" else {}
                return self.send_json(200, fn(user, b, *[unquote(g) for g in m.groups()]))
            self.send_json(404, {"error": "Not found."})
        except Problem as e:
            self.send_json(e.status, {"error": str(e)})
        except Exception as e:  # don't leak internals to the browser
            self.log_message("ERROR %r", e)
            self.send_json(500, {"error": "Server error. Check the server window."})

    def serve_file(self, path):
        rel = unquote(path).lstrip("/") or "index.html"
        full = os.path.realpath(os.path.join(FRONTEND, rel))
        if not full.startswith(os.path.realpath(FRONTEND) + os.sep) or not os.path.isfile(full):
            data = b"Not found"
            self._headers(404, "text/plain", len(data))
            return self.wfile.write(data) if self.command != "HEAD" else None
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        with open(full, "rb") as f:
            data = f.read()
        cache = "no-cache" if rel.endswith((".html", ".js", ".css")) else "max-age=86400"
        self._headers(200, ctype, len(data), {"Cache-Control": cache})
        if self.command != "HEAD":
            self.wfile.write(data)

    def route(self):
        path = urlparse(self.path).path
        if path == "/healthz":  # for cloud health checks
            return self.send_json(200, {"ok": True})
        if path.startswith("/api/"):
            self.handle_api(path)
        elif self.command in ("GET", "HEAD"):
            self.serve_file(path)
        else:
            self.send_json(405, {"error": "Method not allowed."})

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = route


# ---------- daily backups ----------
def backup_loop(data_dir, keep_days):
    bdir = os.path.join(data_dir, "backups")
    os.makedirs(bdir, exist_ok=True)
    while True:
        dest = os.path.join(bdir, "ems-%s.db" % today())
        if not os.path.exists(dest):
            try:
                STORE.backup(dest)
                print("Backup written:", dest, flush=True)
            except Exception as e:
                print("Backup failed:", e, flush=True)
            for old in sorted(glob.glob(os.path.join(bdir, "ems-*.db")))[:-keep_days]:
                os.remove(old)
        time.sleep(3600)


def main():
    global STORE
    ap = argparse.ArgumentParser(description="Empties Management System server")
    env = os.environ.get
    ap.add_argument("--host", default=env("EMS_HOST", "0.0.0.0"), help="0.0.0.0 = reachable from other PCs (default)")
    ap.add_argument("--port", type=int, default=int(env("PORT", env("EMS_PORT", "8000"))))
    ap.add_argument("--data", default=env("EMS_DATA", os.path.join(ROOT, "data")), help="folder for ems.db and backups")
    ap.add_argument("--keep-backups", type=int, default=int(env("EMS_KEEP_BACKUPS", "30")), help="days of daily backups to keep")
    ap.add_argument("--demo", action="store_true", default=env("EMS_DEMO", "").lower() in ("1", "true", "yes"),
                    help="fill an empty database with made-up demo data")
    a = ap.parse_args()

    STORE = Store(os.path.join(a.data, "ems.db"))
    Handler.routes = route_table()
    pw = STORE.ensure_admin(os.environ.get("EMS_ADMIN_PASSWORD"))
    if pw:
        print("=" * 60)
        print(" First run: created user  admin  with password  %s" % pw)
        print(" Sign in and change it (key button, bottom left).")
        print("=" * 60, flush=True)
    if a.demo and STORE.seed_demo():
        print("Demo mode: filled the empty database with made-up sample data.", flush=True)
    threading.Thread(target=backup_loop, args=(a.data, a.keep_backups), daemon=True).start()

    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    print("EMS running on http://localhost:%d  (Ctrl+C to stop)" % a.port, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
