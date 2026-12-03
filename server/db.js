const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'abs.db');
const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    leetcode_username TEXT,
    avatar INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER,
    last_heartbeat_ms INTEGER,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user_start ON sessions(user_id, start_ms);

  CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    weekly_quota INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS memberships (
    group_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
    status TEXT NOT NULL CHECK(status IN ('invited', 'requested', 'active')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id) REFERENCES groups(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    group_id INTEGER NOT NULL,
    created_by INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (group_id) REFERENCES groups(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS nudges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user INTEGER NOT NULL,
    to_user INTEGER NOT NULL,
    group_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (from_user) REFERENCES users(id),
    FOREIGN KEY (to_user) REFERENCES users(id),
    FOREIGN KEY (group_id) REFERENCES groups(id)
  );

  CREATE INDEX IF NOT EXISTS idx_nudges_cooldown ON nudges(from_user, to_user, group_id);

  CREATE TABLE IF NOT EXISTS solved_problems (
    user_id INTEGER NOT NULL,
    slug TEXT NOT NULL,
    difficulty TEXT NOT NULL CHECK(difficulty IN ('Easy', 'Medium', 'Hard')),
    solved_at_ms INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_solved_problems_user_time ON solved_problems(user_id, solved_at_ms);

  -- Study tab: goals, tasks, per-user Pomodoro settings and runs.
  -- Status of a goal is derived from its tasks, never stored.
  CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    position INTEGER NOT NULL,
    done_at_ms INTEGER,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS study_settings (
    user_id INTEGER PRIMARY KEY,
    focus_min INTEGER NOT NULL DEFAULT 25,
    short_break_min INTEGER NOT NULL DEFAULT 5,
    long_break_min INTEGER NOT NULL DEFAULT 15,
    sessions_total INTEGER NOT NULL DEFAULT 4,
    sessions_per_long_break INTEGER NOT NULL DEFAULT 4,
    mute_alerts INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS study_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    goal_id INTEGER,
    task_id INTEGER,
    mode TEXT NOT NULL CHECK(mode IN ('pomodoro', 'marathon')),
    status TEXT NOT NULL CHECK(status IN ('ready', 'running', 'paused', 'waiting', 'ended')),
    phase TEXT NOT NULL CHECK(phase IN ('focus', 'short_break', 'long_break')),
    phase_index INTEGER NOT NULL DEFAULT 0,
    phase_started_ms INTEGER,
    phase_ends_ms INTEGER,
    remaining_ms INTEGER,
    focus_done INTEGER NOT NULL DEFAULT 0,
    settings_json TEXT NOT NULL DEFAULT '',
    skipped_json TEXT NOT NULL DEFAULT '',
    undo_json TEXT NOT NULL DEFAULT '',
    notified_key TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT CHECK(end_reason IN ('goal_done', 'sessions_done', 'quit', 'idle', 'goal_removed')),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_goals_user ON goals(user_id);
  CREATE INDEX IF NOT EXISTS idx_tasks_goal_pos ON tasks(goal_id, position);
  CREATE INDEX IF NOT EXISTS idx_study_runs_status_phase_end ON study_runs(status, phase_ends_ms);
  -- A user can have only one active (not ended) run at a time.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_study_runs_active_user ON study_runs(user_id) WHERE ended_at IS NULL;
`);

// Migration: add avatar column for existing databases
try { db.exec('ALTER TABLE users ADD COLUMN avatar INTEGER NOT NULL DEFAULT 0'); } catch (e) {}

// Migration: add color_index to memberships
try { db.exec('ALTER TABLE memberships ADD COLUMN color_index INTEGER'); } catch (e) {}
// Backfill color_index for existing active members by join order per group
const { assignColorIndex } = require('./colors');
const missingColors = db.prepare(
  "SELECT group_id, user_id FROM memberships WHERE status = 'active' AND color_index IS NULL ORDER BY group_id, created_at"
).all();
for (const row of missingColors) {
  const ci = assignColorIndex(db, row.group_id);
  db.prepare('UPDATE memberships SET color_index = ? WHERE group_id = ? AND user_id = ?')
    .run(ci, row.group_id, row.user_id);
}

// Migration: add Study-tab columns to sessions (additive only, safe to re-run).
// Each stretch of focus time becomes a row; goal_id/task_id/run_id are nullable
// because old rows (and quick runs) have none.
for (const col of [
  'run_id INTEGER REFERENCES study_runs(id) ON DELETE SET NULL',
  'goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL',
  'task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL',
  'kind TEXT',
  'completed INTEGER',
]) {
  try { db.exec('ALTER TABLE sessions ADD COLUMN ' + col); } catch (e) {}
}

db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_run ON sessions(run_id)');

// Migration: add the one-level Undo slot to study_runs (additive, safe to re-run).
try { db.exec("ALTER TABLE study_runs ADD COLUMN undo_json TEXT NOT NULL DEFAULT ''"); } catch (e) {}

// Migration: convert any session left open at upgrade time into a quick
// marathon run, so an in-progress session is not lost (Study step 3).
// Only runs when the session has no run and the user has no active run yet.
const orphanSessions = db.prepare(`
  SELECT s.id, s.user_id, s.start_ms FROM sessions s
  WHERE s.end_ms IS NULL AND s.run_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM study_runs r WHERE r.user_id = s.user_id AND r.ended_at IS NULL
    )
`).all();
for (const s of orphanSessions) {
  const info = db.prepare(`
    INSERT INTO study_runs
      (user_id, goal_id, task_id, mode, status, phase, phase_index, phase_started_ms,
       phase_ends_ms, remaining_ms, focus_done, settings_json, skipped_json, version, created_at)
    VALUES (?, NULL, NULL, 'marathon', 'running', 'focus', 0, ?, NULL, NULL, 0, '', '[]', 1, ?)
  `).run(s.user_id, s.start_ms, s.start_ms);
  db.prepare('UPDATE sessions SET run_id = ?, kind = ? WHERE id = ?')
    .run(info.lastInsertRowid, 'marathon', s.id);
}

module.exports = db;
