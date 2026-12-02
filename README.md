# Empties Management System (EMS) – Jaipur Plant

Tracks returnable empties (bins, pallets, trays) through the plant:
**Received → Washing → Pack & dispatch → Gate → Challans / MIS**.

One PC (or server) runs the EMS server. Every other PC, the gate PC, or a phone
on the plant network opens it in a browser. All data is stored in one place,
so every PC always sees the same numbers.

## What you need

- **Python 3.8 or newer**: the only requirement. Nothing else needs to be installed,
  and no internet connection is needed.
  Check by opening Command Prompt and typing `python --version`.
- Chrome or Edge on the PCs that use it.

## Start it

**Windows:** double-click `start.bat`
**Linux / Mac:** run `./start.sh`

The first time, the window shows a password for the user **admin**. Note it down,
sign in, and change it straight away with the **key button** (bottom left).

Then open:

- on the same PC: `http://localhost:8000`
- on other PCs: `http://<IP of the server PC>:8000`, for example `http://10.20.30.40:8000`
  (find the IP with `ipconfig` on Windows)

If other PCs can't connect, Windows Firewall is probably blocking port 8000.
Ask IT to allow it, or allow Python when Windows asks.

Keep the window open. Closing it stops EMS for everyone.

## First-time setup (as admin)

1. **Empties & suppliers → Suppliers**: add your suppliers.
2. **Empties & suppliers → Empties**: add each empty with the code printed on its label.
   Trays are added by tray number and colour.
3. **Empties & suppliers → Daily requirement**: daily quantity per supplier per empty.
4. **Users**: create accounts.
   - **Admin**: everything
   - **Store**: receive, pack, gate, washing
   - **Viewer**: look only

## Where the data is

| What | Where |
|---|---|
| Database (all data) | `data/ems.db` |
| Automatic daily backups (last 30 days) | `data/backups/ems-YYYY-MM-DD.db` |

To restore a backup: stop the server, copy the backup over `data/ems.db`
(and delete `ems.db-wal` / `ems.db-shm` if present), start again.
**Copy the `data` folder to another drive or a network share regularly.**

## Options

```
python server/server.py --port 8080          # different port
python server/server.py --data D:\EMSdata    # keep data somewhere else
python server/server.py --keep-backups 90    # keep 90 days of backups
```

Set the environment variable `EMS_ADMIN_PASSWORD` before the very first start to
choose the first admin password yourself. `python server/server.py --demo` fills an
empty database with made-up sample data for showing the app.

## Cloud server

To run EMS on a cloud server (Docker, AWS, Azure, Railway, Render…), see
**`DEPLOY-CLOUD.md`**. Start with demo data (`EMS_DEMO=1`) until IT approves real data.

## Run the tests

```
python -m unittest tests/test_api.py -v
```

## Project layout

```
frontend/          the screens (HTML, CSS, JavaScript, fonts, QR library)
server/server.py   web server + API (/api/...)
server/store.py    database and all business rules (numbering, permissions, checks)
tests/             automatic tests
data/              created on first start: database + backups
```

## Security notes

- Passwords are stored hashed (PBKDF2), never as plain text.
- Every action is checked on the server: a Store or Viewer user can't do admin
  things even by editing the page.
- Sessions last 12 hours. Switching a user off signs them out immediately.
- 5 wrong passwords lock that user ID for 1 minute.
- Every change is written to a log table (`log` in the database) with who did it and when.
- It runs on plain HTTP, which is fine on the plant network. For HTTPS, put it behind
  the plant's web server / reverse proxy (IT can do this).

## Phone camera scanning

Browsers only allow the camera on `https://` pages or on `localhost`. On plain
`http://<ip>:8000`, use a USB/Bluetooth barcode scanner (works everywhere) or
ask IT for HTTPS.
