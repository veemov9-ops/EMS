# Putting EMS on a cloud server

> **Use demo data until IT approves.** Real plant data (suppliers, quantities,
> vehicle numbers) should not go to an outside cloud without IT's written OK.
> Demo mode (`EMS_DEMO=1`) fills the app with made-up data so you can show it safely.

EMS is one small Python program and one database file. Anything that can run a
Docker container or Python 3.8+ can host it.

## What every option needs

| Need | Why |
|---|---|
| A **persistent disk / volume** mounted at `/data` | The database lives there. Without it, data is wiped on every restart. |
| **HTTPS** (most platforms give it for free) | Passwords travel encrypted; phone-camera scanning works |
| Port from the `PORT` variable | EMS reads it automatically |

## Settings (environment variables)

| Variable | Example | Meaning |
|---|---|---|
| `EMS_UTC_OFFSET` | `+05:30` | Plant time zone. Cloud servers run on UTC; without this, dates and gate times are 5½ h off. Already set in the Dockerfile. |
| `EMS_ADMIN_PASSWORD` | a strong password | Password of `admin` on the **first** start only (otherwise a random one is printed in the logs) |
| `EMS_DEMO` | `1` | Fill an **empty** database with made-up sample data. Never touches a database that has data. |
| `EMS_DATA` | `/data` | Where the database and daily backups go |
| `PORT` | `8000` | Usually set by the platform |
| `EMS_SECURE_COOKIES` | `1` | Force secure cookies (only if your HTTPS proxy doesn't send `X-Forwarded-Proto`) |
| `EMS_KEEP_BACKUPS` | `30` | Days of daily backups kept in `/data/backups` |

Health check URL for the platform: `/healthz`

## Option A: any Linux server with Docker (AWS EC2, Azure VM, DigitalOcean, …)

```
# copy the EMS folder to the server, then:
docker compose up -d
docker compose logs ems          # shows the first admin password
```
`docker-compose.yml` keeps the data in a Docker volume and restarts EMS automatically.
For HTTPS, put Caddy or nginx in front (Caddy gets a free certificate in one line:
`caddy reverse-proxy --from ems.yourdomain.com --to localhost:8000`).

## Option B: a container platform (Railway, Render, Fly.io, Azure Container Apps, Google Cloud Run…)

1. Push this folder to a private GitHub repository (or upload it).
2. Create a new service from it. The platform finds the `Dockerfile` by itself.
3. **Add a volume / persistent disk mounted at `/data`.** This is the step people miss.
   Platforms without persistent disks (e.g. Cloud Run, free Render) lose all data on restart:
   use them only for demos.
4. Set `EMS_ADMIN_PASSWORD` and, for a demo, `EMS_DEMO=1`.
   **Railway:** volumes are mounted as root, so also set `RAILWAY_RUN_UID=0`
   (otherwise EMS can't write its database).
5. Deploy and open the URL the platform gives you (already HTTPS).

## Option C: a Windows server or plant PC

No Docker needed. See `README.md` (`start.bat`). Set `EMS_UTC_OFFSET` only if
that PC's clock is not on Indian time.

## Backups on the cloud

EMS writes a daily copy to `/data/backups`, but that is on the same disk.
Also turn on the platform's volume snapshots, or copy `/data/backups` somewhere else regularly.

## Moving later (cloud ↔ plant server)

Stop EMS, copy `/data/ems.db` to the new place, start EMS there. Nothing else to migrate.
