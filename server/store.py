"""
Empties Management System - data layer (SQLite).

Everything that reads or changes data lives here, so the web server stays thin.
All business rules (who may do what, numbering, validation) are enforced here,
not in the browser.

Python 3.8+ standard library only.
"""
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time

ROLES = ("Admin", "Store", "Viewer")
CATS = ("Bin", "Pallet", "Tray", "Other")
COLOURS = ("Green", "White", "Orange", "Blue", "Grey", "Yellow", "Black", "Purple")
SESSION_HOURS = 12
PBKDF2_ROUNDS = 200_000


class Problem(Exception):
    """A user-facing error. status is the HTTP status to send."""

    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


SCHEMA = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL,
  created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS suppliers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS types(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, cat TEXT NOT NULL, tray_no TEXT, colour TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS req(
  sup_id TEXT NOT NULL REFERENCES suppliers(id), type_id TEXT NOT NULL REFERENCES types(id),
  qty INTEGER NOT NULL, PRIMARY KEY(sup_id, type_id));
CREATE TABLE IF NOT EXISTS challans(
  no TEXT PRIMARY KEY, seq INTEGER NOT NULL, sup_id TEXT NOT NULL REFERENCES suppliers(id),
  date TEXT NOT NULL, status TEXT NOT NULL, entry TEXT,
  packed_by TEXT, packed_at TEXT,
  vehicle TEXT, lr TEXT, gate_entry TEXT, gate_by TEXT, gate_at TEXT, gate_time TEXT);
CREATE TABLE IF NOT EXISTS challan_items(
  no TEXT NOT NULL REFERENCES challans(no), type_id TEXT NOT NULL REFERENCES types(id),
  qty INTEGER NOT NULL, PRIMARY KEY(no, type_id));
CREATE TABLE IF NOT EXISTS receipts(
  no TEXT PRIMARY KEY, seq INTEGER NOT NULL, sup_id TEXT NOT NULL REFERENCES suppliers(id),
  date TEXT NOT NULL, ref TEXT, entry TEXT, by_user TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipt_items(
  no TEXT NOT NULL REFERENCES receipts(no), type_id TEXT NOT NULL REFERENCES types(id),
  qty INTEGER NOT NULL, PRIMARY KEY(no, type_id));
CREATE TABLE IF NOT EXISTS washing(
  id TEXT PRIMARY KEY, seq INTEGER NOT NULL, type_id TEXT NOT NULL REFERENCES types(id),
  qty INTEGER NOT NULL, out_date TEXT NOT NULL, back_date TEXT, sent_by TEXT, back_by TEXT);
CREATE TABLE IF NOT EXISTS counters(name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT, action TEXT NOT NULL, detail TEXT);
CREATE INDEX IF NOT EXISTS ix_challans_sup_date ON challans(sup_id, date);
CREATE INDEX IF NOT EXISTS ix_receipts_date ON receipts(date);
"""

START_COUNTERS = {"challan": 1000, "receipt": 0, "batch": 0, "supplier": 0}

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _plant_tz():
    """EMS_UTC_OFFSET like +05:30 pins the plant's clock (cloud servers run on UTC).
    Not set = use this computer's own clock."""
    v = os.environ.get("EMS_UTC_OFFSET", "").strip()
    m = re.match(r"^([+-])(\d{1,2}):?(\d{2})$", v)
    if not m:
        return None
    mins = int(m.group(2)) * 60 + int(m.group(3))
    return dt.timezone(dt.timedelta(minutes=mins if m.group(1) == "+" else -mins))


PLANT_TZ = _plant_tz()


def now():
    """Current plant time (naive, so it prints like local time)."""
    if PLANT_TZ is None:
        return dt.datetime.now()
    return dt.datetime.now(PLANT_TZ).replace(tzinfo=None)


def now_iso():
    return now().isoformat(timespec="seconds")


def today():
    return now().date().isoformat()


def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), PBKDF2_ROUNDS).hex()
    return h, salt


def check_pw(pw, h, salt):
    return hmac.compare_digest(hash_pw(pw, salt)[0], h)


# ---------- small validators ----------
def _text(v, label, maxlen=120, required=True):
    v = str(v if v is not None else "").strip()
    if required and not v:
        raise Problem("Fill in " + label + ".")
    if len(v) > maxlen:
        raise Problem(label + " is too long.")
    return v


def _int(v, label, lo=0, hi=1_000_000):
    try:
        n = int(v)
    except (TypeError, ValueError):
        raise Problem(label + " must be a whole number.")
    if n < lo or n > hi:
        raise Problem("%s must be between %d and %d." % (label, lo, hi))
    return n


def _date(v):
    v = str(v or "")
    if not DATE_RE.match(v):
        raise Problem("Date must look like 2026-12-01.")
    try:
        dt.date.fromisoformat(v)
    except ValueError:
        raise Problem("That date does not exist.")
    return v


def _entry(v):
    return v if v in ("Scan", "Manual", "Scan + manual") else "Scan"


def _password(pw):
    pw = str(pw or "")
    if len(pw) < 6:
        raise Problem("Password must be at least 6 characters.")
    if len(pw) > 200:
        raise Problem("Password is too long.")
    return pw


class Store:
    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()  # one writer at a time; plenty for a plant LAN
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(SCHEMA)
        for k, v in START_COUNTERS.items():
            self.db.execute("INSERT OR IGNORE INTO counters(name,value) VALUES(?,?)", (k, v))
        self.failed = {}  # user id -> [count, first_fail_time] for login throttling

    # ---------- plumbing ----------
    def q(self, sql, args=()):
        return self.db.execute(sql, args).fetchall()

    def one(self, sql, args=()):
        return self.db.execute(sql, args).fetchone()

    def tx(self):
        store = self

        class _Tx:
            def __enter__(self_):
                store.lock.acquire()
                store.db.execute("BEGIN IMMEDIATE")

            def __exit__(self_, et, ev, tb):
                try:
                    store.db.execute("ROLLBACK" if et else "COMMIT")
                finally:
                    store.lock.release()
                return False

        return _Tx()

    def next_no(self, name):
        self.db.execute("UPDATE counters SET value=value+1 WHERE name=?", (name,))
        return self.one("SELECT value FROM counters WHERE name=?", (name,))[0]

    def log(self, user, action, detail=None):
        self.db.execute(
            "INSERT INTO log(at,user_id,action,detail) VALUES(?,?,?,?)",
            (now_iso(), user["id"] if user else None, action, json.dumps(detail) if detail is not None else None),
        )

    def backup(self, dest):
        """Safe online copy of the database (works while the server is running)."""
        with self.lock:
            out = sqlite3.connect(dest)
            self.db.backup(out)
            out.close()

    # ---------- users & sessions ----------
    def ensure_admin(self, password=None):
        """On first run create an 'admin' account. Returns the password if one was generated."""
        with self.tx():
            if self.one("SELECT 1 FROM users LIMIT 1"):
                return None
            pw = password or secrets.token_urlsafe(9)
            h, s = hash_pw(pw)
            self.db.execute(
                "INSERT INTO users(id,name,role,active,pw_hash,pw_salt,created) VALUES('admin','Admin','Admin',1,?,?,?)",
                (h, s, now_iso()),
            )
            self.log(None, "first-run admin created")
            return pw

    def login(self, uid, pw):
        uid = str(uid or "").strip().lower()
        f = self.failed.get(uid)
        if f and f[0] >= 5 and time.time() - f[1] < 60:
            raise Problem("Too many wrong tries. Wait a minute and try again.", 429)
        with self.lock:
            u = self.one("SELECT * FROM users WHERE id=?", (uid,))
            if not u or not check_pw(str(pw or ""), u["pw_hash"], u["pw_salt"]):
                if not f or time.time() - f[1] >= 60:
                    f = self.failed[uid] = [0, time.time()]
                f[0] += 1
                raise Problem("Wrong user ID or password.", 401)
            if not u["active"]:
                raise Problem("This account is switched off.", 403)
            self.failed.pop(uid, None)
        token = secrets.token_urlsafe(32)
        with self.tx():
            self.db.execute("DELETE FROM sessions WHERE expires<?", (time.time(),))
            self.db.execute(
                "INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)",
                (token, u["id"], time.time() + SESSION_HOURS * 3600),
            )
            self.log(dict(u), "login")
        return token, self.user_public(u)

    def logout(self, token):
        with self.tx():
            self.db.execute("DELETE FROM sessions WHERE token=?", (token,))

    def user_for(self, token):
        if not token:
            return None
        with self.lock:
            r = self.one(
                "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1",
                (token, time.time()),
            )
        return dict(r) if r else None

    @staticmethod
    def user_public(u):
        return {"id": u["id"], "name": u["name"], "role": u["role"], "active": bool(u["active"])}

    # ---------- permissions ----------
    @staticmethod
    def need(user, what):
        role = user["role"]
        ok = role == "Admin" or (what == "work" and role == "Store")
        if not ok:
            raise Problem("You don't have permission to do that.", 403)

    # ---------- full state for the browser ----------
    def state(self, user):
        with self.lock:
            types = []
            for t in self.q("SELECT * FROM types ORDER BY created, id"):
                d = {"id": t["id"], "name": t["name"], "cat": t["cat"]}
                if t["tray_no"]:
                    d["trayNo"] = t["tray_no"]
                if t["colour"]:
                    d["colour"] = t["colour"]
                types.append(d)
            suppliers = [{"id": s["id"], "name": s["name"]} for s in self.q("SELECT * FROM suppliers ORDER BY created, id")]
            req = {s["id"]: {} for s in suppliers}
            for r in self.q("SELECT * FROM req"):
                req.setdefault(r["sup_id"], {})[r["type_id"]] = r["qty"]

            def items(table):
                out = {}
                for r in self.q("SELECT * FROM %s" % table):
                    out.setdefault(r["no"], {})[r["type_id"]] = r["qty"]
                return out

            ci, ri = items("challan_items"), items("receipt_items")
            challans = []
            for c in self.q("SELECT * FROM challans ORDER BY seq"):
                challans.append({
                    "no": c["no"], "sup": c["sup_id"], "date": c["date"], "items": ci.get(c["no"], {}),
                    "entry": c["entry"], "status": c["status"], "by": c["packed_by"],
                    "vehicle": c["vehicle"], "lr": c["lr"], "gateEntry": c["gate_entry"], "time": c["gate_time"],
                })
            receipts = [{
                "no": r["no"], "sup": r["sup_id"], "date": r["date"], "items": ri.get(r["no"], {}),
                "entry": r["entry"], "ref": r["ref"], "by": r["by_user"],
            } for r in self.q("SELECT * FROM receipts ORDER BY seq")]
            washing = [{
                "id": w["id"], "type": w["type_id"], "qty": w["qty"], "out": w["out_date"], "back": w["back_date"],
            } for w in self.q("SELECT * FROM washing ORDER BY seq")]
            users = [self.user_public(u) for u in self.q("SELECT * FROM users ORDER BY created")] if user["role"] == "Admin" else []
        return {
            "types": types, "suppliers": suppliers, "req": req, "users": users,
            "challans": challans, "receipts": receipts, "washing": washing, "today": today(),
        }

    # ---------- helpers for items ----------
    def _check_sup(self, sup):
        if not self.one("SELECT 1 FROM suppliers WHERE id=?", (sup,)):
            raise Problem("Unknown supplier.")

    def _check_items(self, items):
        if not isinstance(items, dict) or not items:
            raise Problem("Scan or add at least one empty.")
        clean = {}
        for k, v in items.items():
            if not self.one("SELECT 1 FROM types WHERE id=?", (k,)):
                raise Problem("Unknown empty: %s" % k)
            n = _int(v, "Quantity", 0, 100000)
            if n:
                clean[k] = n
        if not clean:
            raise Problem("Scan or add at least one empty.")
        return clean

    # ---------- daily work ----------
    def add_receipt(self, user, b):
        self.need(user, "work")
        with self.tx():
            self._check_sup(b.get("sup"))
            items = self._check_items(b.get("items"))
            date, ref = _date(b.get("date")), _text(b.get("ref"), "Reference", 60, False)
            seq = self.next_no("receipt")
            no = "RC-%d" % seq
            self.db.execute(
                "INSERT INTO receipts(no,seq,sup_id,date,ref,entry,by_user,created) VALUES(?,?,?,?,?,?,?,?)",
                (no, seq, b["sup"], date, ref, _entry(b.get("entry")), user["name"], now_iso()),
            )
            self.db.executemany("INSERT INTO receipt_items(no,type_id,qty) VALUES(?,?,?)", [(no, k, v) for k, v in items.items()])
            self.log(user, "receipt", {"no": no, "sup": b["sup"], "items": items})
        return no

    def add_challan(self, user, b):
        self.need(user, "work")
        with self.tx():
            self._check_sup(b.get("sup"))
            items = self._check_items(b.get("items"))
            date = _date(b.get("date"))
            seq = self.next_no("challan")
            no = "DC-%d" % seq
            self.db.execute(
                "INSERT INTO challans(no,seq,sup_id,date,status,entry,packed_by,packed_at) VALUES(?,?,?,?,?,?,?,?)",
                (no, seq, b["sup"], date, "packed", _entry(b.get("entry")), user["name"], now_iso()),
            )
            self.db.executemany("INSERT INTO challan_items(no,type_id,qty) VALUES(?,?,?)", [(no, k, v) for k, v in items.items()])
            self.log(user, "challan packed", {"no": no, "sup": b["sup"], "items": items})
        return no

    def gate_out(self, user, no, b):
        self.need(user, "work")
        with self.tx():
            c = self.one("SELECT * FROM challans WHERE no=?", (no,))
            if not c:
                raise Problem("No challan %s." % no, 404)
            if c["status"] == "out":
                raise Problem("%s already left on %s." % (no, c["date"]), 409)
            veh = _text(b.get("vehicle"), "the vehicle number", 30).upper()
            lr = _text(b.get("lr"), "LR no.", 40, False)
            t = now()
            self.db.execute(
                "UPDATE challans SET status='out', date=?, vehicle=?, lr=?, gate_entry=?, gate_by=?, gate_at=?, gate_time=? WHERE no=?",
                (t.date().isoformat(), veh, lr, "Manual" if b.get("entry") == "Manual" else "Scan",
                 user["name"], t.isoformat(timespec="seconds"), t.strftime("%H:%M"), no),
            )
            self.log(user, "gate out", {"no": no, "vehicle": veh, "lr": lr})

    def send_washing(self, user, b):
        self.need(user, "work")
        with self.tx():
            t = b.get("type")
            if not self.one("SELECT 1 FROM types WHERE id=?", (t,)):
                raise Problem("Unknown empty.")
            qty = _int(b.get("qty"), "Quantity", 1, 100000)
            seq = self.next_no("batch")
            wid = "W-%d" % seq
            self.db.execute(
                "INSERT INTO washing(id,seq,type_id,qty,out_date,sent_by) VALUES(?,?,?,?,?,?)",
                (wid, seq, t, qty, today(), user["name"]),
            )
            self.log(user, "washing sent", {"id": wid, "type": t, "qty": qty})
        return wid

    def washing_back(self, user, wid):
        self.need(user, "work")
        with self.tx():
            w = self.one("SELECT * FROM washing WHERE id=?", (wid,))
            if not w:
                raise Problem("No washing batch %s." % wid, 404)
            if w["back_date"]:
                raise Problem("%s was already returned." % wid, 409)
            self.db.execute("UPDATE washing SET back_date=?, back_by=? WHERE id=?", (today(), user["name"], wid))
            self.log(user, "washing returned", {"id": wid})

    # ---------- setup (admin) ----------
    def _code_taken(self, code):
        return self.one(
            "SELECT 1 FROM types WHERE upper(id)=? OR upper(name)=? OR upper(ifnull(tray_no,''))=?",
            (code, code, code),
        )

    def add_type(self, user, b):
        self.need(user, "admin")
        cat = b.get("cat")
        if cat not in CATS:
            raise Problem("Pick a type: Bin, Pallet, Tray or Other.")
        code = _text(b.get("code"), "the code", 40).upper()
        with self.tx():
            if cat == "Tray":
                colour = b.get("colour")
                if colour not in COLOURS:
                    raise Problem("Pick the tray colour.")
                tid = code + "-" + colour.upper()
                if self.one("SELECT 1 FROM types WHERE id=?", (tid,)):
                    raise Problem("This tray already exists.", 409)
                self.db.execute(
                    "INSERT INTO types(id,name,cat,tray_no,colour,created) VALUES(?,?,?,?,?,?)",
                    (tid, colour + " · " + code, "Tray", code, colour, now_iso()),
                )
            else:
                name = _text(b.get("name"), "the name", 80)
                if self._code_taken(code):
                    raise Problem("That code already exists.", 409)
                tid = code
                self.db.execute(
                    "INSERT INTO types(id,name,cat,created) VALUES(?,?,?,?)", (tid, name, cat, now_iso())
                )
            self.log(user, "empty added", {"id": tid})
        return tid

    def add_supplier(self, user, b):
        self.need(user, "admin")
        name = _text(b.get("name"), "a name", 120)
        with self.tx():
            if self.one("SELECT 1 FROM suppliers WHERE name=? COLLATE NOCASE", (name,)):
                raise Problem("That supplier already exists.", 409)
            sid = "S%d" % self.next_no("supplier")
            self.db.execute("INSERT INTO suppliers(id,name,created) VALUES(?,?,?)", (sid, name, now_iso()))
            self.log(user, "supplier added", {"id": sid, "name": name})
        return sid

    def set_req(self, user, b):
        self.need(user, "admin")
        with self.tx():
            self._check_sup(b.get("sup"))
            if not self.one("SELECT 1 FROM types WHERE id=?", (b.get("type"),)):
                raise Problem("Unknown empty.")
            v = b.get("qty")
            if v is None or str(v).strip() == "":
                self.db.execute("DELETE FROM req WHERE sup_id=? AND type_id=?", (b["sup"], b["type"]))
            else:
                self.db.execute(
                    "INSERT INTO req(sup_id,type_id,qty) VALUES(?,?,?) ON CONFLICT(sup_id,type_id) DO UPDATE SET qty=excluded.qty",
                    (b["sup"], b["type"], _int(v, "Requirement", 0, 100000)),
                )
            self.log(user, "requirement", {"sup": b["sup"], "type": b["type"], "qty": v})

    def add_user(self, user, b):
        self.need(user, "admin")
        uid = _text(b.get("id"), "User ID", 40).lower()
        if not re.match(r"^[a-z0-9._-]+$", uid):
            raise Problem("User ID can use only letters, numbers, dot, dash and underscore.")
        name = _text(b.get("name"), "Name", 80)
        role = b.get("role")
        if role not in ROLES:
            raise Problem("Pick a role.")
        h, s = hash_pw(_password(b.get("pw")))
        with self.tx():
            if self.one("SELECT 1 FROM users WHERE id=?", (uid,)):
                raise Problem("That user ID is taken.", 409)
            self.db.execute(
                "INSERT INTO users(id,name,role,active,pw_hash,pw_salt,created) VALUES(?,?,?,?,?,?,?)",
                (uid, name, role, 1, h, s, now_iso()),
            )
            self.log(user, "user added", {"id": uid, "role": role})

    def update_user(self, user, uid, b):
        self.need(user, "admin")
        with self.tx():
            u = self.one("SELECT * FROM users WHERE id=?", (uid,))
            if not u:
                raise Problem("No such user.", 404)
            if uid == user["id"] and ("role" in b or "active" in b):
                raise Problem("You can't change your own role or switch yourself off.")
            if "role" in b:
                if b["role"] not in ROLES:
                    raise Problem("Pick a role.")
                self.db.execute("UPDATE users SET role=? WHERE id=?", (b["role"], uid))
            if "active" in b:
                self.db.execute("UPDATE users SET active=? WHERE id=?", (1 if b["active"] else 0, uid))
                if not b["active"]:
                    self.db.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
            if "pw" in b:
                h, s = hash_pw(_password(b["pw"]))
                self.db.execute("UPDATE users SET pw_hash=?, pw_salt=? WHERE id=?", (h, s, uid))
                self.db.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
            # never leave the system without an active admin
            if not self.one("SELECT 1 FROM users WHERE role='Admin' AND active=1"):
                raise Problem("There must be at least one active Admin.")
            self.log(user, "user changed", {"id": uid, "fields": sorted(k for k in b if k != "pw") + (["password"] if "pw" in b else [])})

    def change_own_password(self, user, b):
        h, s = hash_pw(_password(b.get("new")))
        with self.tx():
            u = self.one("SELECT * FROM users WHERE id=?", (user["id"],))
            if not check_pw(str(b.get("old") or ""), u["pw_hash"], u["pw_salt"]):
                raise Problem("Current password is wrong.", 403)
            self.db.execute("UPDATE users SET pw_hash=?, pw_salt=? WHERE id=?", (h, s, user["id"]))
            self.log(user, "password changed")

    # ---------- demo data (EMS_DEMO=1) ----------
    def seed_demo(self):
        """Fill an EMPTY database with made-up suppliers, empties and 10 days of activity,
        so the app can be shown without real plant data. Does nothing if suppliers exist."""
        with self.lock:
            if self.one("SELECT 1 FROM suppliers LIMIT 1"):
                return False
        sysu = {"id": "admin", "name": "Demo", "role": "Admin"}
        sups = [self.add_supplier(sysu, {"name": n}) for n in
                ("Demo Supplier A (Precision Parts)", "Demo Supplier B (Auto Components)", "Demo Supplier C (Metal Works)")]
        for cat, code, name, col in [("Bin", "BIN-600", "Bin 600x400", None), ("Bin", "BIN-300", "Bin 300x200", None),
                                     ("Pallet", "PAL-1200", "Pallet 1200x1000", None), ("Tray", "T12", None, "Green"),
                                     ("Tray", "T12", None, "Blue"), ("Tray", "T18", None, "Orange"),
                                     ("Other", "LID-01", "Lid (small)", None)]:
            self.add_type(sysu, {"cat": cat, "code": code, "name": name, "colour": col})
        need = {sups[0]: {"BIN-600": 40, "T12-GREEN": 60, "T18-ORANGE": 30},
                sups[1]: {"BIN-300": 50, "PAL-1200": 8, "T12-BLUE": 40},
                sups[2]: {"BIN-600": 25, "LID-01": 20, "PAL-1200": 4}}
        for s, row in need.items():
            for t, q in row.items():
                self.set_req(sysu, {"sup": s, "type": t, "qty": q})
        base = now().date()
        vehicles = ["RJ14 GB 4521", "RJ14 CA 7710", "RJ20 TA 1188", "RJ14 GD 0932"]
        for back in range(9, -1, -1):
            d = (base - dt.timedelta(days=back)).isoformat()
            for i, s in enumerate(sups):
                if (back + i) % 7 == 3:
                    continue  # now and then a supplier gets nothing that day: shows some backlog
                items = {t: max(1, round(q * (0.9 + 0.03 * ((back + i) % 4)))) for t, q in need[s].items()}
                no = self.add_challan(sysu, {"sup": s, "date": d, "items": items, "entry": "Scan"})
                if back == 0 and i == 2:
                    continue  # one challan still waiting at the gate today
                self.gate_out(sysu, no, {"vehicle": vehicles[(back + i) % 4], "lr": "LR%d" % (5300 + back * 3 + i)})
                with self.tx():
                    self.db.execute("UPDATE challans SET date=?, gate_time=? WHERE no=?",
                                    (d, "%02d:%02d" % (9 + i * 2, 5 + back * 5 % 50), no))
            if back % 2 == 0:
                s = sups[back // 2 % 3]
                self.add_receipt(sysu, {"sup": s, "date": d, "ref": "SC-%d" % (8800 + back),
                                        "items": {t: max(1, q - 4) for t, q in need[s].items()}})
        for t, q, back, done in [("BIN-600", 120, 5, True), ("T12-GREEN", 200, 3, True), ("PAL-1200", 30, 2, False), ("T12-BLUE", 150, 0, False)]:
            wid = self.send_washing(sysu, {"type": t, "qty": q})
            with self.tx():
                self.db.execute("UPDATE washing SET out_date=? WHERE id=?", ((base - dt.timedelta(days=back)).isoformat(), wid))
            if done:
                self.washing_back(sysu, wid)
                with self.tx():
                    self.db.execute("UPDATE washing SET back_date=? WHERE id=?", ((base - dt.timedelta(days=back - 1)).isoformat(), wid))
        return True
