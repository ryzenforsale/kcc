-- DisasterNet database schema (SQLite)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Floor plans uploaded by a warden (image lives in uploads/floors/)
CREATE TABLE IF NOT EXISTS floors (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    image       TEXT    NOT NULL,
    created_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    token       TEXT    NOT NULL UNIQUE,
    name        TEXT    NOT NULL,
    room        TEXT    NOT NULL,
    created_at  TEXT    NOT NULL,
    last_seen   TEXT    NOT NULL,
    is_system   INTEGER NOT NULL DEFAULT 0,
    muted_until TEXT,                      -- UTC ISO time; NULL/past = can chat
    floor_id    INTEGER REFERENCES floors(id),
    pos_x       REAL,                      -- 0-100 % across the floor plan
    pos_y       REAL,                      -- 0-100 % down the floor plan
    loc_updated TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    body        TEXT    NOT NULL,
    created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);

CREATE TABLE IF NOT EXISTS requests (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    category    TEXT    NOT NULL,          -- water | food | medical | trapped | other
    room        TEXT    NOT NULL,
    note        TEXT    NOT NULL DEFAULT '',
    status      TEXT    NOT NULL DEFAULT 'open',   -- open | taken | done
    taken_by    INTEGER REFERENCES users(id),
    taken_at    TEXT,
    done_by     INTEGER REFERENCES users(id),
    done_at     TEXT,
    created_at  TEXT    NOT NULL,
    floor_id    INTEGER REFERENCES floors(id),   -- location snapshot at request time
    pos_x       REAL,
    pos_y       REAL
);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);

CREATE TABLE IF NOT EXISTS announcements (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT    NOT NULL,          -- urgent | poll
    message     TEXT    NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 5000,
    created_at  TEXT    NOT NULL,
    created_by  TEXT    NOT NULL DEFAULT 'admin'
);

CREATE TABLE IF NOT EXISTS announcement_seen (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    announcement_id INTEGER NOT NULL REFERENCES announcements(id),
    user_id         INTEGER NOT NULL REFERENCES users(id),
    seen_at         TEXT    NOT NULL,
    UNIQUE (announcement_id, user_id)
);

CREATE TABLE IF NOT EXISTS announcement_responses (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    announcement_id INTEGER NOT NULL REFERENCES announcements(id),
    user_id         INTEGER NOT NULL REFERENCES users(id),
    answer          TEXT    NOT NULL,      -- yes | no
    created_at      TEXT    NOT NULL,
    UNIQUE (announcement_id, user_id)
);

-- Missing-person reports (photo is stored as a filename in uploads/missing/)
CREATE TABLE IF NOT EXISTS missing_posts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    name         TEXT    NOT NULL,
    age          TEXT    NOT NULL DEFAULT '',
    height       TEXT    NOT NULL DEFAULT '',
    description  TEXT    NOT NULL DEFAULT '',
    photo        TEXT    NOT NULL DEFAULT '',
    status       TEXT    NOT NULL DEFAULT 'open',   -- open | found
    created_at   TEXT    NOT NULL,
    resolved_by  INTEGER REFERENCES users(id),
    resolved_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_missing_status ON missing_posts(status);

-- Community information comments on a missing-person post
CREATE TABLE IF NOT EXISTS missing_comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id     INTEGER NOT NULL REFERENCES missing_posts(id),
    user_id     INTEGER NOT NULL REFERENCES users(id),
    body        TEXT    NOT NULL,
    created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missing_comments_post ON missing_comments(post_id);
