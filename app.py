#!/usr/bin/env python3
"""
DisasterNet - offline group chat, help requests, and warden console.

Runs on a Raspberry Pi. No internet required: the Pi is the Wi-Fi access point,
the web server, and the database all at once.

    python3 app.py init      # create / migrate the database
    python3 app.py           # run on port 80

Environment variables:
    DISASTERNET_DB          path to the sqlite file
    DISASTERNET_PORT        listen port (default 80)
    DISASTERNET_CAPTIVE     1 = answer phone "is there internet?" probes with a redirect
    DISASTERNET_PORTAL_URL  where to send captured phones (default http://10.42.0.1/)
    DISASTERNET_ADMIN_USER  admin login name (default admin)
    DISASTERNET_ADMIN_PASS  admin password  (default admin)
    DISASTERNET_SECRET      cookie signing secret (auto-generated if absent)
"""
import os
import re
import io
import sys
import time
import hmac
import uuid
import shutil
import sqlite3
import secrets
import datetime
import subprocess
from functools import wraps

from flask import (
    Flask, g, request, redirect, render_template,
    jsonify, make_response, session, abort, send_from_directory,
)

try:
    from PIL import Image, ImageOps
except ImportError:  # pragma: no cover - Pillow is installed on the Pi
    Image = None
    ImageOps = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DISASTERNET_DB") or os.path.join(BASE_DIR, "disasternet.db")
PORT = int(os.environ.get("DISASTERNET_PORT", "80"))
CAPTIVE = os.environ.get("DISASTERNET_CAPTIVE", "0") == "1"
PORTAL_URL = os.environ.get("DISASTERNET_PORTAL_URL", "http://10.42.0.1/")

ADMIN_USER = os.environ.get("DISASTERNET_ADMIN_USER", "admin")
ADMIN_PASS = os.environ.get("DISASTERNET_ADMIN_PASS", "admin")

MAX_MSG = 500
MAX_NOTE = 200
MAX_NAME = 24
MAX_ROOM = 16
MAX_ALERT = 300
ALERT_WINDOW_MIN = 20          # how long an unanswered alert keeps being delivered
MAX_TIMEOUT_MIN = 24 * 60      # longest chat timeout a warden can set

# Missing-person reports
MAX_MISSING_NAME = 60
MAX_MISSING_AGE = 8
MAX_MISSING_HEIGHT = 16
MAX_MISSING_DESC = 400
MAX_COMMENT = 300
MAX_PHOTO = 10 * 1024 * 1024   # accept up to 10 MB, then shrink on the server
PHOTO_MAX_DIM = 1000           # longest edge of the stored image
PHOTO_QUALITY = 82             # JPEG quality of the stored image
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads", "missing")
FLOOR_DIR = os.path.join(BASE_DIR, "uploads", "floors")
MAX_FLOOR_NAME = 40

CATEGORIES = ("water", "food", "medical", "trapped", "other")
PRIORITY = {"trapped": 0, "medical": 1, "water": 2, "food": 3, "other": 4}

PROBE_HOSTS = (
    "connectivitycheck", "captive.apple.com", "msftconnecttest", "msftncsi",
    "gstatic", "apple.com", "google.com", "googleapis", "cloudflare",
)
PROBE_PATHS = (
    "/generate_204", "/gen_204", "/hotspot-detect.html", "/connecttest.txt",
    "/ncsi.txt", "/redirect", "/canonical.html", "/success.txt",
)


def _load_secret():
    env = os.environ.get("DISASTERNET_SECRET")
    if env:
        return env
    path = os.path.join(BASE_DIR, ".secret")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            value = fh.read().strip()
            if value:
                return value
    except OSError:
        pass
    value = secrets.token_hex(32)
    try:
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(value)
        os.chmod(path, 0o600)
    except OSError:
        pass
    return value


app = Flask(__name__)
app.secret_key = _load_secret()
app.config.update(
    JSON_SORT_KEYS=False,
    MAX_CONTENT_LENGTH=12 * 1024 * 1024,
    TEMPLATES_AUTO_RELOAD=True,
    SEND_FILE_MAX_AGE_DEFAULT=0,
    SESSION_COOKIE_NAME="dn_admin_session",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    PERMANENT_SESSION_LIFETIME=datetime.timedelta(hours=12),
)

_last_post = {}
_last_comment = {}
_login_fails = {}
_dev_cache = {"t": 0.0, "v": None}


# --------------------------------------------------------------------- helpers

def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def minutes_ago(n):
    return (datetime.datetime.now(datetime.timezone.utc)
            - datetime.timedelta(minutes=n)).isoformat(timespec="seconds")


def clean(text, limit):
    text = (text or "").strip()
    text = "".join(ch for ch in text if ch == "\n" or ch >= " ")
    return text[:limit]


def mute_active(user):
    """True while a warden-imposed chat timeout is still in force."""
    if user is None or "muted_until" not in user.keys():
        return False
    until = user["muted_until"]
    return bool(until and until > now_iso())


def db():
    if "db" not in g:
        conn = sqlite3.connect(DB_PATH, timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        g.db = conn
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def init_db():
    with sqlite3.connect(DB_PATH) as conn:
        with open(os.path.join(BASE_DIR, "schema.sql"), "r", encoding="utf-8") as fh:
            conn.executescript(fh.read())

        cols = {row[1] for row in conn.execute("PRAGMA table_info(users)")}
        if "is_system" not in cols:
            conn.execute("ALTER TABLE users ADD COLUMN is_system INTEGER NOT NULL DEFAULT 0")
        for name, ddl in (
            ("muted_until", "TEXT"),
            ("floor_id", "INTEGER"),
            ("pos_x", "REAL"),
            ("pos_y", "REAL"),
            ("loc_updated", "TEXT"),
        ):
            if name not in cols:
                conn.execute(f"ALTER TABLE users ADD COLUMN {name} {ddl}")

        rcols = {row[1] for row in conn.execute("PRAGMA table_info(requests)")}
        for name, ddl in (("floor_id", "INTEGER"), ("pos_x", "REAL"), ("pos_y", "REAL")):
            if name not in rcols:
                conn.execute(f"ALTER TABLE requests ADD COLUMN {name} {ddl}")

        row = conn.execute("SELECT id FROM users WHERE is_system = 1 LIMIT 1").fetchone()
        if row is None:
            stamp = now_iso()
            conn.execute(
                "INSERT INTO users (token, name, room, created_at, last_seen, is_system)"
                " VALUES (?,?,?,?,?,1)",
                ("system:warden", "Warden", "Command", stamp, stamp),
            )
        conn.commit()
    os.chmod(DB_PATH, 0o600)
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    os.makedirs(FLOOR_DIR, exist_ok=True)
    try:
        os.chmod(os.path.dirname(UPLOAD_DIR), 0o755)
        os.chmod(UPLOAD_DIR, 0o755)
        os.chmod(FLOOR_DIR, 0o755)
    except OSError:
        pass


# ------------------------------------------------------------------------ auth

def current_user():
    token = request.cookies.get("dn_token")
    if not token:
        return None
    return db().execute("SELECT * FROM users WHERE token = ?", (token,)).fetchone()


def is_admin():
    return session.get("admin") is True


def system_user_id():
    row = db().execute("SELECT id FROM users WHERE is_system = 1 LIMIT 1").fetchone()
    if row is not None:
        return row["id"]
    row = db().execute("SELECT id FROM users WHERE name = 'Warden' LIMIT 1").fetchone()
    return row["id"] if row else None


def admin_api_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not is_admin():
            return jsonify(error="admin login required"), 401
        return fn(*args, **kwargs)
    return wrapper


def admin_page_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not is_admin():
            return redirect("/admin/login")
        return fn(*args, **kwargs)
    return wrapper


def add_message(user_id, body):
    conn = db()
    conn.execute(
        "INSERT INTO messages (user_id, body, created_at) VALUES (?,?,?)",
        (user_id, body, now_iso()),
    )
    conn.commit()


def pending_alerts(conn, user_id):
    cutoff = minutes_ago(ALERT_WINDOW_MIN)
    rows = conn.execute(
        """SELECT a.id, a.kind, a.message, a.duration_ms, a.created_at
             FROM announcements a
            WHERE a.created_at >= ?
              AND NOT EXISTS (SELECT 1 FROM announcement_seen s
                               WHERE s.announcement_id = a.id AND s.user_id = ?)
              AND NOT EXISTS (SELECT 1 FROM announcement_responses r
                               WHERE r.announcement_id = a.id AND r.user_id = ?)
            ORDER BY a.id ASC""",
        (cutoff, user_id, user_id),
    ).fetchall()
    return [dict(r) for r in rows]


def _detect_image(head):
    """Return a file extension for a known image magic number, else None."""
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return None


def _is_heic(head):
    """HEIC/HEIF files are ISO-BMFF containers with an ftyp box."""
    if len(head) < 12 or head[4:8] != b"ftyp":
        return False
    brand = head[8:12]
    return brand in (b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1")


def save_photo(storage):
    """Validate an uploaded image, shrink it, and store it on disk.

    Accepts up to 10 MB from the phone, then re-encodes to a ~1000 px JPEG.
    Re-encoding also strips EXIF/GPS metadata.
    """
    if storage is None or not storage.filename:
        return ""
    data = storage.read(MAX_PHOTO + 1)
    if not data:
        raise ValueError(
            "That photo is empty (still in iCloud/cloud?). Download it, then retry.")
    if len(data) > MAX_PHOTO:
        raise ValueError("photo is larger than 10 MB")
    if _is_heic(data[:16]):
        raise ValueError(
            "iPhone HEIC photo — set Camera to \"Most Compatible\", or pick a JPEG/PNG.")
    if _detect_image(data[:16]) is None:
        raise ValueError("photo must be a JPEG, PNG or WebP image")

    os.makedirs(UPLOAD_DIR, exist_ok=True)
    name = uuid.uuid4().hex + ".jpg"
    path = os.path.join(UPLOAD_DIR, name)

    if Image is None:
        # No Pillow: store the original bytes under the detected extension.
        ext = _detect_image(data[:16])
        name = uuid.uuid4().hex + "." + ext
        path = os.path.join(UPLOAD_DIR, name)
        with open(path, "wb") as fh:
            fh.write(data)
    else:
        try:
            with Image.open(io.BytesIO(data)) as img:
                img = ImageOps.exif_transpose(img)
                if img.mode in ("RGBA", "LA", "P"):
                    img = img.convert("RGBA")
                    bg = Image.new("RGB", img.size, (255, 255, 255))
                    bg.paste(img, mask=img.split()[-1])
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
                img.thumbnail((PHOTO_MAX_DIM, PHOTO_MAX_DIM), Image.LANCZOS)
                img.save(path, "JPEG", quality=PHOTO_QUALITY, optimize=True)
        except Exception:
            raise ValueError("photo could not be read — try a JPEG or PNG")

    os.chmod(path, 0o644)
    return name


def save_floor_image(storage):
    """Validate and store a floor-plan image, capped at 1600 px."""
    if storage is None or not storage.filename:
        raise ValueError("floor-plan image required")
    data = storage.read(MAX_PHOTO + 1)
    if not data:
        raise ValueError("that image is empty")
    if len(data) > MAX_PHOTO:
        raise ValueError("floor plan is larger than 10 MB")
    if _is_heic(data[:16]):
        raise ValueError("HEIC isn't supported — upload a JPEG or PNG")
    if _detect_image(data[:16]) is None:
        raise ValueError("floor plan must be a JPEG, PNG or WebP image")

    os.makedirs(FLOOR_DIR, exist_ok=True)
    name = uuid.uuid4().hex + ".jpg"
    path = os.path.join(FLOOR_DIR, name)

    if Image is None:
        with open(path, "wb") as fh:
            fh.write(data)
    else:
        try:
            with Image.open(io.BytesIO(data)) as img:
                img = ImageOps.exif_transpose(img)
                if img.mode in ("RGBA", "LA", "P"):
                    img = img.convert("RGBA")
                    bg = Image.new("RGB", img.size, (255, 255, 255))
                    bg.paste(img, mask=img.split()[-1])
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
                img.thumbnail((1600, 1600), Image.LANCZOS)
                img.save(path, "JPEG", quality=88, optimize=True)
        except Exception:
            raise ValueError("floor plan could not be read — try a JPEG or PNG")

    os.chmod(path, 0o644)
    return name


def floor_rows(conn):
    return [dict(r) for r in conn.execute(
        "SELECT id, name, image, created_at FROM floors ORDER BY id ASC"
    ).fetchall()]


def people_locations(conn):
    cutoff = minutes_ago(5)
    return [dict(r) for r in conn.execute(
        """SELECT id, name, room, floor_id, pos_x, pos_y, loc_updated,
                  CASE WHEN last_seen >= ? THEN 1 ELSE 0 END AS online
             FROM users
            WHERE is_system = 0 AND floor_id IS NOT NULL
                  AND pos_x IS NOT NULL AND pos_y IS NOT NULL
            ORDER BY id ASC""",
        (cutoff,),
    ).fetchall()]


def sos_locations(conn):
    return [dict(r) for r in conn.execute(
        """SELECT r.id, r.category, r.room, r.floor_id, r.pos_x, r.pos_y,
                  u.name AS requester
             FROM requests r JOIN users u ON u.id = r.user_id
            WHERE r.status != 'done' AND r.floor_id IS NOT NULL
                  AND r.pos_x IS NOT NULL AND r.pos_y IS NOT NULL
            ORDER BY r.id ASC"""
    ).fetchall()]


def missing_posts(conn, limit=100, include_resolved=False):
    """Posts plus their community comments, newest first."""
    where = "" if include_resolved else "WHERE p.status != 'found'"
    rows = conn.execute(
        f"""SELECT p.id, p.name, p.age, p.height, p.description, p.photo,
                   p.status, p.created_at, p.resolved_at,
                   p.user_id AS reporter_id, u.name AS reporter, u.room AS reporter_room
              FROM missing_posts p JOIN users u ON u.id = p.user_id
              {where}
             ORDER BY (p.status = 'open') DESC, p.id DESC
             LIMIT ?""",
        (limit,),
    ).fetchall()
    posts = [dict(r) for r in rows]
    if not posts:
        return posts

    marks = ",".join("?" * len(posts))
    comments = conn.execute(
        f"""SELECT c.id, c.post_id, c.body, c.created_at,
                   u.name, u.room, u.is_system
              FROM missing_comments c JOIN users u ON u.id = c.user_id
             WHERE c.post_id IN ({marks})
             ORDER BY c.id ASC""",
        [p["id"] for p in posts],
    ).fetchall()
    by_post = {}
    for c in comments:
        by_post.setdefault(c["post_id"], []).append(dict(c))
    for p in posts:
        p["comments"] = by_post.get(p["id"], [])[-50:]
    return posts


def wifi_client_count():
    """Number of devices associated with the hotspot. Needs CAP_NET_ADMIN."""
    now = time.time()
    if now - _dev_cache["t"] < 5:
        return _dev_cache["v"]
    value = None
    iw = shutil.which("iw") or "/usr/sbin/iw"
    try:
        res = subprocess.run([iw, "dev", "wlan0", "station", "dump"],
                             capture_output=True, text=True, timeout=3)
        if res.returncode == 0:
            value = sum(1 for line in res.stdout.splitlines() if line.startswith("Station"))
    except Exception:
        value = None
    _dev_cache.update(t=now, v=value)
    return value


# -------------------------------------------------------------- captive portal

@app.before_request
def captive_portal():
    if not CAPTIVE:
        return None
    host = (request.host or "").split(":")[0].lower()
    if any(h in host for h in PROBE_HOSTS) or request.path in PROBE_PATHS:
        return redirect(PORTAL_URL, code=302)
    return None


@app.errorhandler(404)
def not_found(_e):
    if CAPTIVE and "text/html" in request.headers.get("Accept", ""):
        return redirect(PORTAL_URL, code=302)
    return jsonify(error="not found"), 404


@app.before_request
def limit_body():
    """Only the photo endpoint may send a large body."""
    length = request.content_length or 0
    if length > 12 * 1024 * 1024:
        if request.path == "/api/missing":
            return jsonify(error="photo is larger than 12 MB"), 413
        return jsonify(error="payload too large"), 413
    if request.path not in ("/api/missing", "/api/admin/floor") and length > 32 * 1024:
        return jsonify(error="payload too large"), 413
    return None


# ------------------------------------------------------------------ user routes

@app.get("/")
def home():
    user = current_user()
    if user is None:
        return redirect("/join")
    return render_template("home.html", me=user)


@app.get("/join")
def join_page():
    if current_user() is not None:
        return redirect("/")
    return render_template("join.html")


@app.post("/join")
def join():
    name = clean(request.form.get("name"), MAX_NAME)
    room = clean(request.form.get("room"), MAX_ROOM)
    if not name or not room:
        return render_template("join.html", error="Please enter your name and room."), 400

    token = secrets.token_urlsafe(24)
    stamp = now_iso()
    db().execute(
        "INSERT INTO users (token, name, room, created_at, last_seen) VALUES (?,?,?,?,?)",
        (token, name, room, stamp, stamp),
    )
    db().commit()

    resp = make_response(redirect("/"))
    resp.set_cookie("dn_token", token, max_age=60 * 60 * 24 * 30,
                    httponly=True, samesite="Lax", path="/")
    return resp


@app.get("/api/state")
def api_state():
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    conn = db()
    stamp = now_iso()
    conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (stamp, user["id"]))
    conn.commit()

    try:
        since_msg = int(request.args.get("since_msg", "0"))
    except ValueError:
        since_msg = 0

    messages = conn.execute(
        """SELECT m.id, m.body, m.created_at, u.name, u.room
             FROM messages m JOIN users u ON u.id = m.user_id
            WHERE m.id > ? ORDER BY m.id ASC LIMIT 200""",
        (since_msg,),
    ).fetchall()

    requests_rows = conn.execute(
        """SELECT r.id, r.category, r.room, r.note, r.status,
                  r.created_at, r.taken_at,
                  u.name AS requester, t.name AS taker,
                  r.user_id AS requester_id, r.taken_by AS taker_id
             FROM requests r
             JOIN users u ON u.id = r.user_id
        LEFT JOIN users t ON t.id = r.taken_by
            WHERE r.status != 'done'"""
    ).fetchall()
    requests_rows = sorted(
        requests_rows,
        key=lambda r: (PRIORITY.get(r["category"], 9), r["created_at"], r["id"]),
    )

    cutoff = minutes_ago(5)
    online = conn.execute(
        "SELECT COUNT(*) AS n FROM users WHERE last_seen >= ? AND is_system = 0", (cutoff,)
    ).fetchone()["n"]

    return jsonify(
        me={"id": user["id"], "name": user["name"], "room": user["room"],
            "muted_until": user["muted_until"],
            "floor_id": user["floor_id"], "pos_x": user["pos_x"],
            "pos_y": user["pos_y"]},
        server_time=stamp,
        online=online,
        messages=[dict(m) for m in messages],
        requests=[dict(r) for r in requests_rows],
        alerts=pending_alerts(conn, user["id"]),
        missing=missing_posts(conn),
        floors=floor_rows(conn),
        people=people_locations(conn),
        sos=sos_locations(conn),
    )


@app.post("/api/message")
def api_message():
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401
    if mute_active(user):
        return jsonify(
            error="You're timed out by a warden",
            muted_until=user["muted_until"],
        ), 403

    if request.is_json:
        raw = (request.get_json(silent=True) or {}).get("body", "")
    else:
        raw = request.form.get("body", "")
    body = clean(raw, MAX_MSG)
    if not body:
        return jsonify(error="empty"), 400

    if time.time() - _last_post.get(user["id"], 0) < 1.0:
        return jsonify(error="slow down"), 429
    _last_post[user["id"]] = time.time()

    add_message(user["id"], body)
    return jsonify(ok=True)


@app.post("/api/location")
def api_location():
    """A user places themselves on a floor plan (x/y are 0-100 %)."""
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    data = request.get_json(silent=True) or request.form
    try:
        floor_id = int(data.get("floor_id"))
        x = float(data.get("x"))
        y = float(data.get("y"))
    except (TypeError, ValueError):
        return jsonify(error="bad location"), 400
    if not (0 <= x <= 100 and 0 <= y <= 100):
        return jsonify(error="bad location"), 400

    conn = db()
    if conn.execute("SELECT 1 FROM floors WHERE id = ?", (floor_id,)).fetchone() is None:
        return jsonify(error="no such floor"), 404

    conn.execute(
        """UPDATE users SET floor_id = ?, pos_x = ?, pos_y = ?, loc_updated = ?
            WHERE id = ?""",
        (floor_id, x, y, now_iso(), user["id"]),
    )
    conn.commit()
    return jsonify(ok=True)


@app.post("/api/request")
def api_request():
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    data = request.get_json(silent=True) or request.form
    category = (data.get("category") or "").strip().lower()
    note = clean(data.get("note"), MAX_NOTE)
    if category not in CATEGORIES:
        return jsonify(error="bad category"), 400

    conn = db()
    conn.execute(
        """INSERT INTO requests
               (user_id, category, room, note, status, created_at,
                floor_id, pos_x, pos_y)
           VALUES (?,?,?,?, 'open', ?, ?, ?, ?)""",
        (user["id"], category, user["room"], note, now_iso(),
         user["floor_id"], user["pos_x"], user["pos_y"]),
    )
    conn.commit()
    return jsonify(ok=True)


@app.post("/api/request/<int:req_id>/take")
def api_take(req_id):
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    conn = db()
    cur = conn.execute(
        """UPDATE requests SET status='taken', taken_by=?, taken_at=?
            WHERE id=? AND status='open'""",
        (user["id"], now_iso(), req_id),
    )
    conn.commit()
    if cur.rowcount == 0:
        return jsonify(error="someone else took it"), 409
    return jsonify(ok=True)


@app.post("/api/request/<int:req_id>/done")
def api_done(req_id):
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    conn = db()
    cur = conn.execute(
        """UPDATE requests SET status='done', done_by=?, done_at=?
            WHERE id=? AND status != 'done'""",
        (user["id"], now_iso(), req_id),
    )
    conn.commit()
    if cur.rowcount == 0:
        return jsonify(error="already done"), 409
    return jsonify(ok=True)


# --------------------------------------------------------- missing persons

@app.get("/uploads/missing/<path:name>")
def missing_photo(name):
    if not re.fullmatch(r"[a-f0-9]{32}\.(?:jpg|png|webp)", name):
        abort(404)
    resp = send_from_directory(UPLOAD_DIR, name, max_age=31536000)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Content-Disposition"] = "inline"
    return resp


@app.get("/uploads/floors/<path:name>")
def floor_photo(name):
    if not re.fullmatch(r"[a-f0-9]{32}\.(?:jpg|png|webp)", name):
        abort(404)
    resp = send_from_directory(FLOOR_DIR, name, max_age=31536000)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Content-Disposition"] = "inline"
    return resp


@app.post("/api/missing")
def api_missing_create():
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    name = clean(request.form.get("name"), MAX_MISSING_NAME)
    if not name:
        return jsonify(error="name required"), 400
    age = clean(request.form.get("age"), MAX_MISSING_AGE)
    height = clean(request.form.get("height"), MAX_MISSING_HEIGHT)
    description = clean(request.form.get("description"), MAX_MISSING_DESC)

    try:
        photo = save_photo(request.files.get("photo"))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    conn = db()
    cur = conn.execute(
        """INSERT INTO missing_posts
               (user_id, name, age, height, description, photo, status, created_at)
           VALUES (?,?,?,?,?,?, 'open', ?)""",
        (user["id"], name, age, height, description, photo, now_iso()),
    )
    conn.commit()
    return jsonify(ok=True, id=cur.lastrowid)


@app.post("/api/missing/<int:post_id>/comment")
def api_missing_comment(post_id):
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    data = request.get_json(silent=True) or request.form
    body = clean(data.get("body"), MAX_COMMENT)
    if not body:
        return jsonify(error="empty"), 400

    conn = db()
    if conn.execute("SELECT 1 FROM missing_posts WHERE id = ?", (post_id,)).fetchone() is None:
        return jsonify(error="no such post"), 404
    if time.time() - _last_comment.get(user["id"], 0) < 2.0:
        return jsonify(error="slow down"), 429
    _last_comment[user["id"]] = time.time()

    conn.execute(
        "INSERT INTO missing_comments (post_id, user_id, body, created_at) VALUES (?,?,?,?)",
        (post_id, user["id"], body, now_iso()),
    )
    conn.commit()
    return jsonify(ok=True)


# ------------------------------------------------------------------- alert ack

@app.post("/api/alert/<int:aid>/seen")
def api_alert_seen(aid):
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401
    conn = db()
    if conn.execute("SELECT 1 FROM announcements WHERE id = ?", (aid,)).fetchone() is None:
        return jsonify(error="no such alert"), 404
    conn.execute(
        "INSERT OR IGNORE INTO announcement_seen (announcement_id, user_id, seen_at)"
        " VALUES (?,?,?)",
        (aid, user["id"], now_iso()),
    )
    conn.commit()
    return jsonify(ok=True)


@app.post("/api/alert/<int:aid>/respond")
def api_alert_respond(aid):
    user = current_user()
    if user is None:
        return jsonify(error="not joined"), 401

    data = request.get_json(silent=True) or request.form
    answer = (data.get("answer") or "").strip().lower()
    if answer not in ("yes", "no"):
        return jsonify(error="answer must be yes or no"), 400

    conn = db()
    row = conn.execute("SELECT kind FROM announcements WHERE id = ?", (aid,)).fetchone()
    if row is None or row["kind"] != "poll":
        return jsonify(error="not a poll"), 404

    conn.execute(
        """INSERT INTO announcement_responses
               (announcement_id, user_id, answer, created_at)
           VALUES (?,?,?,?)
           ON CONFLICT(announcement_id, user_id)
           DO UPDATE SET answer = excluded.answer, created_at = excluded.created_at""",
        (aid, user["id"], answer, now_iso()),
    )
    conn.commit()
    return jsonify(ok=True)


# ----------------------------------------------------------------- admin auth

def _client_ip():
    return request.remote_addr or "?"


def _login_allowed(ip):
    now = time.time()
    attempts = [t for t in _login_fails.get(ip, []) if now - t < 300]
    _login_fails[ip] = attempts
    return len(attempts) < 10


def _note_fail(ip):
    _login_fails.setdefault(ip, []).append(time.time())


@app.get("/admin/login")
def admin_login_page():
    if is_admin():
        return redirect("/admin")
    return render_template("admin_login.html")


@app.post("/admin/login")
def admin_login():
    ip = _client_ip()
    if not _login_allowed(ip):
        return render_template("admin_login.html",
                               error="Too many attempts. Wait a few minutes."), 429

    username = (request.form.get("username") or "").strip()
    password = request.form.get("password") or ""

    ok = (hmac.compare_digest(username, ADMIN_USER)
          and hmac.compare_digest(password, ADMIN_PASS))
    if not ok:
        _note_fail(ip)
        return render_template("admin_login.html",
                               error="Wrong admin ID or password."), 401

    session.clear()
    session["admin"] = True
    session.permanent = True
    return redirect("/admin")


@app.get("/admin/logout")
def admin_logout():
    session.clear()
    return redirect("/")


@app.get("/admin")
@admin_page_required
def admin_page():
    return render_template("admin.html")


# ---------------------------------------------------------------- admin data

@app.get("/api/admin/state")
@admin_api_required
def api_admin_state():
    conn = db()
    online_cut = minutes_ago(1)
    today = datetime.datetime.now(datetime.timezone.utc).replace(
        hour=0, minute=0, second=0, microsecond=0).isoformat(timespec="seconds")
    history_cut = minutes_ago(ALERT_WINDOW_MIN * 3)

    users = [dict(r) for r in conn.execute(
        """SELECT id, name, room, last_seen, muted_until,
                  floor_id, pos_x, pos_y, loc_updated,
                  CASE WHEN last_seen >= ? THEN 1 ELSE 0 END AS online
             FROM users
            WHERE is_system = 0
            ORDER BY online DESC, last_seen DESC
            LIMIT 300""",
        (online_cut,),
    ).fetchall()]

    requests_rows = [dict(r) for r in conn.execute(
        """SELECT r.id, r.category, r.room, r.note, r.status,
                  r.created_at, r.taken_at, r.floor_id, r.pos_x, r.pos_y,
                  u.name AS requester, t.name AS taker
             FROM requests r
             JOIN users u ON u.id = r.user_id
        LEFT JOIN users t ON t.id = r.taken_by
            WHERE r.status != 'done'"""
    ).fetchall()]
    requests_rows.sort(
        key=lambda r: (PRIORITY.get(r["category"], 9), r["created_at"], r["id"]))

    done_today = conn.execute(
        "SELECT COUNT(*) AS n FROM requests WHERE status='done' AND done_at >= ?",
        (today,),
    ).fetchone()["n"]

    messages = [dict(m) for m in conn.execute(
        """SELECT m.id, m.body, m.created_at, u.name, u.room, u.is_system
             FROM messages m JOIN users u ON u.id = m.user_id
            ORDER BY m.id DESC LIMIT 100"""
    ).fetchall()]
    messages.reverse()

    alert_rows = conn.execute(
        """SELECT id, kind, message, duration_ms, created_at
             FROM announcements
            WHERE created_at >= ?
            ORDER BY id DESC LIMIT 20""",
        (history_cut,),
    ).fetchall()
    responses = conn.execute(
        """SELECT r.announcement_id, r.answer, r.created_at, u.name, u.room
             FROM announcement_responses r JOIN users u ON u.id = r.user_id
            WHERE r.announcement_id IN
                  (SELECT id FROM announcements WHERE created_at >= ?)
            ORDER BY r.created_at DESC""",
        (history_cut,),
    ).fetchall()
    by_alert = {}
    for r in responses:
        by_alert.setdefault(r["announcement_id"], []).append(dict(r))

    alerts = []
    for a in alert_rows:
        item = dict(a)
        rows = by_alert.get(a["id"], [])
        item["yes"] = sum(1 for x in rows if x["answer"] == "yes")
        item["no"] = sum(1 for x in rows if x["answer"] == "no")
        item["responses"] = rows
        alerts.append(item)

    return jsonify(
        server_time=now_iso(),
        stats={
            "online": sum(u["online"] for u in users),
            "people": len(users),
            "devices": wifi_client_count(),
            "open": sum(1 for r in requests_rows if r["status"] == "open"),
            "taken": sum(1 for r in requests_rows if r["status"] == "taken"),
            "done_today": done_today,
        },
        users=users,
        requests=requests_rows,
        messages=messages,
        alerts=alerts,
        missing=missing_posts(conn, limit=200, include_resolved=True),
        floors=floor_rows(conn),
        people=people_locations(conn),
        sos=sos_locations(conn),
    )


@app.post("/api/admin/announce")
@admin_api_required
def api_admin_announce():
    data = request.get_json(silent=True) or request.form
    kind = (data.get("kind") or "").strip().lower()
    message = clean(data.get("message"), MAX_ALERT)
    if kind not in ("urgent", "poll"):
        return jsonify(error="kind must be urgent or poll"), 400
    if not message:
        return jsonify(error="message required"), 400
    try:
        duration = int(data.get("duration_ms") or 5000)
    except (TypeError, ValueError):
        duration = 5000
    duration = max(2000, min(duration, 15000))

    conn = db()
    conn.execute(
        """INSERT INTO announcements (kind, message, duration_ms, created_at, created_by)
           VALUES (?,?,?,?,?)""",
        (kind, message, duration, now_iso(), ADMIN_USER),
    )
    conn.commit()
    return jsonify(ok=True)


@app.post("/api/admin/chat")
@admin_api_required
def api_admin_chat():
    data = request.get_json(silent=True) or request.form
    body = clean(data.get("body"), MAX_MSG)
    if not body:
        return jsonify(error="empty"), 400
    sid = system_user_id()
    if sid is None:
        return jsonify(error="no warden account"), 500
    add_message(sid, body)
    return jsonify(ok=True)


@app.post("/api/admin/request/<int:req_id>/done")
@admin_api_required
def api_admin_done(req_id):
    conn = db()
    sid = system_user_id()
    cur = conn.execute(
        """UPDATE requests SET status='done', done_by=?, done_at=?
            WHERE id=? AND status != 'done'""",
        (sid, now_iso(), req_id),
    )
    conn.commit()
    return jsonify(ok=cur.rowcount > 0)


@app.post("/api/admin/user/<int:user_id>/timeout")
@admin_api_required
def api_admin_timeout(user_id):
    data = request.get_json(silent=True) or request.form
    try:
        minutes = int(data.get("minutes", 0))
    except (TypeError, ValueError):
        return jsonify(error="bad minutes"), 400
    minutes = max(0, min(minutes, MAX_TIMEOUT_MIN))

    conn = db()
    target = conn.execute(
        "SELECT id, name FROM users WHERE id = ? AND is_system = 0", (user_id,)
    ).fetchone()
    if target is None:
        return jsonify(error="no such user"), 404

    if minutes == 0:
        conn.execute("UPDATE users SET muted_until = NULL WHERE id = ?", (user_id,))
        conn.commit()
        return jsonify(ok=True, muted_until=None)

    until = (datetime.datetime.now(datetime.timezone.utc)
             + datetime.timedelta(minutes=minutes)).isoformat(timespec="seconds")
    conn.execute("UPDATE users SET muted_until = ? WHERE id = ?", (until, user_id))
    conn.commit()
    return jsonify(ok=True, muted_until=until, name=target["name"], minutes=minutes)


@app.post("/api/admin/floor")
@admin_api_required
def api_admin_floor_create():
    name = clean(request.form.get("name"), MAX_FLOOR_NAME)
    if not name:
        return jsonify(error="floor name required"), 400
    try:
        image = save_floor_image(request.files.get("image"))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    conn = db()
    cur = conn.execute(
        "INSERT INTO floors (name, image, created_at) VALUES (?,?,?)",
        (name, image, now_iso()),
    )
    conn.commit()
    return jsonify(ok=True, id=cur.lastrowid, name=name, image=image)


@app.post("/api/admin/floor/<int:floor_id>/delete")
@admin_api_required
def api_admin_floor_delete(floor_id):
    conn = db()
    row = conn.execute("SELECT image FROM floors WHERE id = ?", (floor_id,)).fetchone()
    if row is None:
        return jsonify(error="no such floor"), 404

    conn.execute(
        "UPDATE users SET floor_id=NULL, pos_x=NULL, pos_y=NULL WHERE floor_id=?",
        (floor_id,),
    )
    conn.execute("DELETE FROM floors WHERE id = ?", (floor_id,))
    conn.commit()
    try:
        os.unlink(os.path.join(FLOOR_DIR, row["image"]))
    except OSError:
        pass
    return jsonify(ok=True)


@app.post("/api/admin/missing/<int:post_id>/comment")
@admin_api_required
def api_admin_missing_comment(post_id):
    data = request.get_json(silent=True) or request.form
    body = clean(data.get("body"), MAX_COMMENT)
    if not body:
        return jsonify(error="empty"), 400

    conn = db()
    if conn.execute("SELECT 1 FROM missing_posts WHERE id = ?", (post_id,)).fetchone() is None:
        return jsonify(error="no such post"), 404
    sid = system_user_id()
    if sid is None:
        return jsonify(error="no warden account"), 500

    conn.execute(
        "INSERT INTO missing_comments (post_id, user_id, body, created_at) VALUES (?,?,?,?)",
        (post_id, sid, body, now_iso()),
    )
    conn.commit()
    return jsonify(ok=True)


@app.post("/api/admin/missing/<int:post_id>/found")
@admin_api_required
def api_admin_missing_found(post_id):
    conn = db()
    sid = system_user_id()
    cur = conn.execute(
        """UPDATE missing_posts
              SET status='found', resolved_by=?, resolved_at=?
            WHERE id=? AND status != 'found'""",
        (sid, now_iso(), post_id),
    )
    conn.commit()
    return jsonify(ok=cur.rowcount > 0)


@app.get("/health")
def health():
    return jsonify(ok=True, time=now_iso(), captive=CAPTIVE)


# ------------------------------------------------------------------------ main

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "init":
        init_db()
        print("database ready at", DB_PATH)
        sys.exit(0)

    init_db()
    print(f"DisasterNet listening on 0.0.0.0:{PORT} (captive={CAPTIVE})")
    app.run(host="0.0.0.0", port=PORT, threaded=True, debug=False)
