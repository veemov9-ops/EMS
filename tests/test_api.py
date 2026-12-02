"""
API tests for the EMS server. Standard library only.

Run from the project folder:  python -m unittest tests/test_api.py -v
Starts its own server on a spare port with a throwaway database.
"""
import http.cookiejar
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Client:
    def __init__(self, base):
        self.base = base
        self.op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def call(self, method, path, body=None):
        req = urllib.request.Request(
            self.base + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json"},
        )
        try:
            r = self.op.open(req)
            return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def login(self, uid, pw):
        return self.call("POST", "/api/login", {"id": uid, "pw": pw})


class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.port = free_port()
        env = dict(os.environ, EMS_ADMIN_PASSWORD="admin-pass")
        cls.proc = subprocess.Popen(
            [sys.executable, os.path.join(ROOT, "server", "server.py"), "--host", "127.0.0.1",
             "--port", str(cls.port), "--data", cls.tmp],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        cls.base = "http://127.0.0.1:%d" % cls.port
        for _ in range(50):
            try:
                urllib.request.urlopen(cls.base + "/")
                break
            except Exception:
                time.sleep(0.1)
        a = cls.admin = Client(cls.base)
        assert a.login("admin", "admin-pass")[0] == 200
        a.call("POST", "/api/suppliers", {"name": "Kota Metal"})
        a.call("POST", "/api/types", {"cat": "Bin", "code": "B600", "name": "Bin 600"})
        a.call("POST", "/api/types", {"cat": "Tray", "code": "T12", "colour": "Green"})
        a.call("POST", "/api/users", {"id": "ravi", "name": "Ravi", "role": "Store", "pw": "store-pass"})
        a.call("POST", "/api/users", {"id": "gate", "name": "Gate", "role": "Viewer", "pw": "view-pass"})

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait()

    def test_frontend_is_served(self):
        html = urllib.request.urlopen(self.base + "/").read().decode()
        self.assertIn("Empties Management System", html)
        self.assertEqual(urllib.request.urlopen(self.base + "/fonts/inter-latin-400-normal.woff2").status, 200)

    def test_no_path_traversal(self):
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(self.base + "/..%2fserver%2fstore.py")
        self.assertEqual(e.exception.code, 404)

    def test_needs_login(self):
        self.assertEqual(Client(self.base).call("GET", "/api/state")[0], 401)

    def test_wrong_password(self):
        self.assertEqual(Client(self.base).login("admin", "nope")[0], 401)

    def test_passwords_never_sent(self):
        s = self.admin.call("GET", "/api/state")[1]
        self.assertEqual({u["id"] for u in s["users"]} >= {"admin", "ravi"}, True)
        for u in s["users"]:
            self.assertEqual(set(u), {"id", "name", "role", "active"})

    def test_store_flow_receipt_pack_gate(self):
        c = Client(self.base)
        self.assertEqual(c.login("ravi", "store-pass")[0], 200)
        st, r = c.call("POST", "/api/receipts", {"sup": "S1", "date": "2026-12-01", "items": {"B600": 10}, "ref": "SC-1"})
        self.assertEqual(st, 200)
        self.assertTrue(r["no"].startswith("RC-"))
        st, ch = c.call("POST", "/api/challans", {"sup": "S1", "date": "2026-12-01", "items": {"B600": 4, "T12-GREEN": 2}})
        self.assertEqual(st, 200)
        no = ch["no"]
        self.assertEqual(c.call("POST", "/api/challans/%s/gate" % no, {"vehicle": "rj14 x 1", "lr": "LR9"})[0], 200)
        st, err = c.call("POST", "/api/challans/%s/gate" % no, {"vehicle": "rj14 x 1"})
        self.assertEqual(st, 409)
        got = [x for x in c.call("GET", "/api/state")[1]["challans"] if x["no"] == no][0]
        self.assertEqual((got["status"], got["vehicle"], got["items"]), ("out", "RJ14 X 1", {"B600": 4, "T12-GREEN": 2}))
        self.assertEqual(c.call("GET", "/api/state")[1]["users"], [])  # store users don't see the user list

    def test_challan_numbers_unique_under_load(self):
        import threading
        nos, lock = [], threading.Lock()

        def pack():
            c = Client(self.base)
            c.login("ravi", "store-pass")
            for _ in range(5):
                st, r = c.call("POST", "/api/challans", {"sup": "S1", "date": "2026-12-01", "items": {"B600": 1}})
                with lock:
                    nos.append(r.get("no"))

        ts = [threading.Thread(target=pack) for _ in range(6)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(len(nos), 30)
        self.assertEqual(len(set(nos)), 30)

    def test_viewer_cannot_change_anything(self):
        c = Client(self.base)
        c.login("gate", "view-pass")
        self.assertEqual(c.call("POST", "/api/challans", {"sup": "S1", "date": "2026-12-01", "items": {"B600": 1}})[0], 403)
        self.assertEqual(c.call("POST", "/api/washing", {"type": "B600", "qty": 3})[0], 403)
        self.assertEqual(c.call("POST", "/api/suppliers", {"name": "X"})[0], 403)

    def test_store_cannot_do_admin_things(self):
        c = Client(self.base)
        c.login("ravi", "store-pass")
        self.assertEqual(c.call("POST", "/api/users", {"id": "x", "name": "X", "role": "Admin", "pw": "123456"})[0], 403)
        self.assertEqual(c.call("PUT", "/api/req", {"sup": "S1", "type": "B600", "qty": 5})[0], 403)

    def test_bad_input_rejected(self):
        a = self.admin
        self.assertEqual(a.call("POST", "/api/challans", {"sup": "S1", "date": "2026-13-45", "items": {"B600": 1}})[0], 400)
        self.assertEqual(a.call("POST", "/api/challans", {"sup": "S1", "date": "2026-12-01", "items": {"NOPE": 1}})[0], 400)
        self.assertEqual(a.call("POST", "/api/challans", {"sup": "S1", "date": "2026-12-01", "items": {}})[0], 400)
        self.assertEqual(a.call("POST", "/api/challans", {"sup": "S99", "date": "2026-12-01", "items": {"B600": 1}})[0], 400)
        self.assertEqual(a.call("POST", "/api/types", {"cat": "Bin", "code": "B600", "name": "dup"})[0], 409)
        self.assertEqual(a.call("POST", "/api/types", {"cat": "Bin", "code": "T12", "name": "clash with tray no."})[0], 409)

    def test_washing_cycle(self):
        a = self.admin
        st, r = a.call("POST", "/api/washing", {"type": "T12-GREEN", "qty": 50})
        self.assertEqual(st, 200)
        self.assertEqual(a.call("POST", "/api/washing/%s/return" % r["id"])[0], 200)
        self.assertEqual(a.call("POST", "/api/washing/%s/return" % r["id"])[0], 409)

    def test_requirement_set_and_clear(self):
        a = self.admin
        a.call("PUT", "/api/req", {"sup": "S1", "type": "B600", "qty": 40})
        self.assertEqual(a.call("GET", "/api/state")[1]["req"]["S1"]["B600"], 40)
        a.call("PUT", "/api/req", {"sup": "S1", "type": "B600", "qty": None})
        self.assertNotIn("B600", a.call("GET", "/api/state")[1]["req"]["S1"])

    def test_switched_off_user_is_logged_out(self):
        a = self.admin
        a.call("POST", "/api/users", {"id": "temp", "name": "Temp", "role": "Store", "pw": "temp-pass"})
        c = Client(self.base)
        c.login("temp", "temp-pass")
        self.assertEqual(c.call("GET", "/api/state")[0], 200)
        a.call("PATCH", "/api/users/temp", {"active": False})
        self.assertEqual(c.call("GET", "/api/state")[0], 401)
        self.assertEqual(Client(self.base).login("temp", "temp-pass")[0], 403)

    def test_admin_cannot_lock_self_out(self):
        self.assertEqual(self.admin.call("PATCH", "/api/users/admin", {"role": "Viewer"})[0], 400)

    def test_password_change_and_reset(self):
        a = self.admin
        a.call("POST", "/api/users", {"id": "pw", "name": "Pw", "role": "Viewer", "pw": "first-pass"})
        c = Client(self.base)
        c.login("pw", "first-pass")
        self.assertEqual(c.call("POST", "/api/me/password", {"old": "wrong", "new": "second-pass"})[0], 403)
        self.assertEqual(c.call("POST", "/api/me/password", {"old": "first-pass", "new": "second-pass"})[0], 200)
        self.assertEqual(Client(self.base).login("pw", "second-pass")[0], 200)
        self.assertEqual(a.call("PATCH", "/api/users/pw", {"pw": "third-pass"})[0], 200)
        self.assertEqual(Client(self.base).login("pw", "third-pass")[0], 200)

    def test_login_throttle(self):
        a = self.admin
        a.call("POST", "/api/users", {"id": "slow", "name": "S", "role": "Viewer", "pw": "slow-pass"})
        for _ in range(5):
            Client(self.base).login("slow", "bad")
        self.assertEqual(Client(self.base).login("slow", "slow-pass")[0], 429)

    def test_backup_file_written(self):
        self.assertTrue(any(f.startswith("ems-") for f in os.listdir(os.path.join(self.tmp, "backups"))))

    def test_healthz(self):
        self.assertEqual(json.loads(urllib.request.urlopen(self.base + "/healthz").read()), {"ok": True})

    def test_cookie_secure_behind_https_proxy(self):
        def cookie(headers):
            req = urllib.request.Request(self.base + "/api/login", method="POST",
                                         data=json.dumps({"id": "ravi", "pw": "store-pass"}).encode(), headers=headers)
            return urllib.request.urlopen(req).headers["Set-Cookie"]
        self.assertNotIn("Secure", cookie({"Content-Type": "application/json"}))
        self.assertIn("Secure", cookie({"Content-Type": "application/json", "X-Forwarded-Proto": "https"}))


class DemoAndClockTest(unittest.TestCase):
    def test_demo_seed_only_on_empty_db(self):
        sys.path.insert(0, os.path.join(ROOT, "server"))
        from store import Store
        st = Store(os.path.join(tempfile.mkdtemp(), "ems.db"))
        st.ensure_admin("x-pass-123")
        self.assertTrue(st.seed_demo())
        self.assertFalse(st.seed_demo())  # never touches a database that already has data
        s = st.state({"id": "admin", "role": "Admin"})
        self.assertEqual(len(s["suppliers"]), 3)
        self.assertTrue(any(c["status"] == "packed" for c in s["challans"]))
        self.assertTrue(all(c["date"] <= s["today"] for c in s["challans"]))

    def test_plant_clock_ignores_server_timezone(self):
        code = ("import sys;sys.path.insert(0,%r);import store,datetime as dt;"
                "ist=dt.datetime.now(dt.timezone(dt.timedelta(hours=5,minutes=30)));"
                "print(abs((store.now()-ist.replace(tzinfo=None)).total_seconds())<5)") % os.path.join(ROOT, "server")
        for tz in ("UTC", "America/New_York"):
            out = subprocess.run([sys.executable, "-c", code], env=dict(os.environ, TZ=tz, EMS_UTC_OFFSET="+05:30"),
                                 capture_output=True, text=True).stdout.strip()
            self.assertEqual(out, "True", tz)


if __name__ == "__main__":
    unittest.main()
