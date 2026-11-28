# DisasterNet — Technical Cheat Sheet

Print this. Glance at it before you present.

---

## Numbers to quote

| Thing | Value |
|---|---|
| Server code | ~700 lines Python (`app.py`) |
| Client code | ~400 lines user JS + ~290 lines admin JS |
| Framework | Flask 3.1.1 on Python 3.13 |
| Database | SQLite, WAL mode, 8 tables |
| Routes | 29 HTTP endpoints |
| Tables | 8 |
| Poll interval | 2 seconds |
| Alert re-delivery window | 20 minutes |
| Message cap | 500 chars · 1 msg/sec/user |
| Request body cap | 64 KB |
| Admin session | 12 hours, signed cookie |
| User session | 30 days, random 24-byte token |
| Login throttle | 10 fails / 5 min / IP |
| Hardware | Raspberry Pi 3B+, 1 GB RAM |
| Cost of hardware | ~₹3,500 |

---

## Stack

- **Backend:** Flask, single file, no ORM (raw SQL, parameterised)
- **DB:** SQLite + WAL (`journal_mode=WAL`, `foreign_keys=ON`)
- **Frontend:** vanilla JS, **zero dependencies, zero CDN**
- **AP:** NetworkManager (`nmcli`) AP mode on `wlan0`
- **DNS/DHCP:** dnsmasq (NetworkManager "shared" mode) + wildcard DNS
- **Service:** systemd, non-root, `Restart=always`

---

## The 9 tables

```
users(id, token UNIQUE, name, room, created_at, last_seen, is_system, muted_until,
      floor_id FK, pos_x, pos_y, loc_updated)
floors(id, name, image, created_at)
messages(id, user_id FK, body, created_at)
requests(id, user_id FK, category, room, note, status, taken_by, taken_at, done_by, done_at, created_at, floor_id, pos_x, pos_y)
announcements(id, kind, message, duration_ms, created_at, created_by)
announcement_seen(id, announcement_id, user_id, seen_at, UNIQUE(aid,uid))
announcement_responses(id, announcement_id, user_id, answer, created_at, UNIQUE(aid,uid))
missing_posts(id, user_id FK, name, age, height, description, photo,
              status open|found, created_at, resolved_by, resolved_at)
missing_comments(id, post_id FK, user_id FK, body, created_at)
```

---

## 29 routes

**User:** `GET /` · `GET/POST /join` · `GET /api/state` · `POST /api/message` · `POST /api/location` · `POST /api/request` · `POST /api/request/<id>/take` · `POST /api/request/<id>/done` · `POST /api/alert/<id>/seen` · `POST /api/alert/<id>/respond` · `POST /api/missing` · `POST /api/missing/<id>/comment` · `GET /uploads/missing/<file>` · `GET /uploads/floors/<file>` · `GET /health`

**Admin:** `GET/POST /admin/login` · `GET /admin/logout` · `GET /admin` · `GET /api/admin/state` · `POST /api/admin/announce` · `POST /api/admin/chat` · `POST /api/admin/request/<id>/done` · `POST /api/admin/missing/<id>/comment` · `POST /api/admin/missing/<id>/found` · `POST /api/admin/user/<id>/timeout` · `POST /api/admin/floor` · `POST /api/admin/floor/<id>/delete`

---

## 10 killer answers

1. **"Why polling, not WebSockets?"** — No extra dependency, survives flaky Wi-Fi, trivial reconnect, no sticky sessions. 2 s latency is fine for humans. Upgrade path: SSE/WebSocket later.
2. **"Two volunteers tap 'I'll help'?"** — `UPDATE ... WHERE status='open'` + `rowcount` check → second gets HTTP 409. Atomic claim, no double-assignment.
3. **"Pi crashes mid-incident?"** — `Restart=always` (2 s), SQLite WAL is crash-safe, unanswered alerts re-deliver for 20 min.
4. **"No passwords for users?"** — `secrets.token_urlsafe(24)` in an HttpOnly cookie, looked up in DB. Name+room is the whole signup. Seconds matter in a disaster.
5. **"How is admin protected?"** — Flask signed session cookie, `hmac.compare_digest` (constant-time), 10-try throttle, HttpOnly + SameSite=Lax, 12 h expiry.
6. **"How do phones auto-open it?"** — Captive-portal detection: match known probe hosts/paths → 302, plus wildcard DNS `address=/#/10.42.0.1`, plus DHCP option 114 (RFC 8910) and 252.
7. **"Does it really work offline?"** — Yes. No CDN, no external fonts, no cloud API. Every byte served by the Pi.
8. **"How many users?"** — ~50–80 phones comfortable on a 3B+. Bottleneck is the per-poll `last_seen` write. Fix: 5 s poll, batch writes, gunicorn.
9. **"Why SQLite?"** — Embedded, zero-config, WAL gives concurrent reads + atomic writes. Postgres on a 1 GB Pi is overkill.
10. **"Is it novel?"** — Not the network tech (PirateBox 2011, Serval, Project OWL). Novel is the *package*: zero-install + warden triage + polls + dual-homed building-Wi-Fi extension at ₹3,500.
11. **"How do photos work?"** - The phone downscales before upload, the server accepts up to 10 MB, checks the magic bytes, re-encodes with Pillow to a 1000 px JPEG (~200 KB, EXIF/GPS stripped), stores a random-named file under `uploads/missing/`, and the DB keeps only the filename. Lazy-loaded thumbnails.
12. **"What stops a malicious upload?"** - Magic-byte allowlist (JPEG/PNG/WebP only), no SVG, random 32-hex filenames, `X-Content-Type-Options: nosniff`, and a 10 MB request cap. Pillow re-encodes every image, so stored files are always clean JPEGs.
13. **"How do you stop chat spam?"** — Wardens mute a user from the People tab (1 min–1 h). The timeout is a `muted_until` timestamp on the user row; the server rejects `POST /api/message` with **403** while it is in the future, so it cannot be bypassed by reloading. The phone shows a live countdown and disables the composer.
14. **"How do you locate people without GPS?"** — The warden uploads a floor-plan image per floor. Each phone taps its spot, stored as `(floor_id, pos_x, pos_y)` percentages, and every client renders the same pins. SOS requests snapshot the pin at creation, so the console shows a red SOS marker even if the person stops responding.

---

## 5-minute demo order

1. Phone joins open Wi-Fi → **portal auto-opens** (captive portal).
2. Join as name + room → chat works.
3. Second phone taps **SOS Water** → appears on warden console with room, sorted by priority.
4. Warden **claims / marks done** → reflected on phones.
5. Warden sends **urgent popup** → all phones full-screen + vibrate + beep; close it.
6. Warden sends **Yes/No poll** → phones answer → live counts on console.
7. Phone opens **Missing**, posts a person with a photo → card appears for everyone.
8. Another phone adds **"I saw her at Gate B"** → comment shows under the post.
9. Warden replies and **marks found** → card greys out.
10. **Unplug the internet cable** → everything still works.
11. Show `systemctl status`, `journalctl`, `sqlite3 .tables`, `curl /health`.

---

## Live commands that look impressive

```bash
systemctl status disasternet --no-pager
journalctl -u disasternet -n 15 --no-pager
sqlite3 /opt/disasternet/disasternet.db ".tables"
curl -s localhost/health
curl -s -o /dev/null -w "%{http_code}\n" localhost/api/state   # 401 = auth works
ss -ltnp | grep ':80'
ls -l /opt/disasternet/.secret /opt/disasternet/disasternet.db  # 600 perms
systemctl show disasternet -p AmbientCapabilities
```

---

## Known limitations (say these before they catch you)

| Limitation | Honest fix |
|---|---|
| HTTP, not HTTPS | Local CA + cert; needed for PWA/service workers |
| Default `admin/admin` | Change env vars before real deployment |
| No CSRF token | SameSite=Lax mitigates; add token for hardening |
| Flask dev server | Move to gunicorn/waitress for production |
| No data retention | Add purge job for old chat |
| Pi 3B+ has no RTC | `fake-hwclock` + NTP when internet exists |
| "Mine" detected by name | Return `user_id` in messages and compare IDs |
| Online window differs (5 min user / 1 min admin) | Unify the cutoff |
| 200-message page cap | Backfill newest-first on fresh load; prune old |
