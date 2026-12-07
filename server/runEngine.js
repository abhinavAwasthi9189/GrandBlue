'use strict';

// runEngine — the Study-tab run engine (Study step 3).
//
// A user has at most one active run: a Pomodoro or a marathon. All of the time
// logic lives here and every function takes `now` (UTC ms) as an argument, so
// tests can fake the clock. The route handlers in server/studyRuns.js stay thin.
//
// Rules (see AGENTS.md "Study tab"):
// - Only focus time is written to `sessions`. Breaks, paused time and waiting
//   time are never counted.
// - A phase never starts by itself. When a phase ends the run goes to
//   `waiting`; the next phase starts when the user taps Start.
// - A focus stretch is one `sessions` row with kind 'focus' (Pomodoro) or
//   'marathon' (marathon). Pause closes the row, resume opens a new one.
// - Runs live only in the database, so they survive a server restart.
// - Pomodoro durations are read from the user's current settings when a phase
//   is set up, so a settings change applies from the next phase. The run's plan
//   (sessions_total, sessions_per_long_break) is frozen at start in
//   settings_json so the count cannot be changed under a running run.

const DEFAULTS = {
  focus_min: 25,
  short_break_min: 5,
  long_break_min: 15,
  sessions_total: 4,
  sessions_per_long_break: 4,
  mute_alerts: 0,
};

// Allowed ranges from the spec, validated on the server.
const RANGES = {
  focus_min: [1, 180],
  short_break_min: [1, 60],
  long_break_min: [1, 120],
  sessions_total: [1, 12],
  sessions_per_long_break: [2, 8],
};

const SETTING_KEYS = ['focus_min', 'short_break_min', 'long_break_min', 'sessions_total', 'sessions_per_long_break'];

function idleMs() {
  // Read lazily: .env is loaded after server/index.js requires this module.
  return (parseFloat(process.env.RUN_IDLE_HOURS) || 2) * 3600000;
}

function minToMs(min) { return min * 60000; }

// ── settings ────────────────────────────────────────────────────────────────

function getSettings(db, userId) {
  const row = db.prepare('SELECT * FROM study_settings WHERE user_id = ?').get(userId);
  return {
    focus_min: row ? row.focus_min : DEFAULTS.focus_min,
    short_break_min: row ? row.short_break_min : DEFAULTS.short_break_min,
    long_break_min: row ? row.long_break_min : DEFAULTS.long_break_min,
    sessions_total: row ? row.sessions_total : DEFAULTS.sessions_total,
    sessions_per_long_break: row ? row.sessions_per_long_break : DEFAULTS.sessions_per_long_break,
    mute_alerts: row ? row.mute_alerts : DEFAULTS.mute_alerts,
  };
}

// Validate a PUT body against the ranges. Missing fields keep the current
// value. Returns { settings } or { error }.
function validateSettings(body, current) {
  const out = Object.assign({}, current);
  for (const key of SETTING_KEYS) {
    if (body[key] === undefined || body[key] === null || body[key] === '') continue;
    const n = Number(body[key]);
    const [min, max] = RANGES[key];
    if (!Number.isInteger(n) || n < min || n > max) {
      return { error: key + ' must be a whole number between ' + min + ' and ' + max };
    }
    out[key] = n;
  }
  if (body.mute_alerts !== undefined) out.mute_alerts = body.mute_alerts ? 1 : 0;
  return { settings: out };
}

function saveSettings(db, userId, settings) {
  // Fill anything missing with the defaults so callers may pass a partial set.
  const s = Object.assign({}, DEFAULTS, settings);
  db.prepare(`
    INSERT INTO study_settings
      (user_id, focus_min, short_break_min, long_break_min, sessions_total, sessions_per_long_break, mute_alerts)
    VALUES (@user_id, @focus_min, @short_break_min, @long_break_min, @sessions_total, @sessions_per_long_break, @mute_alerts)
    ON CONFLICT(user_id) DO UPDATE SET
      focus_min = excluded.focus_min,
      short_break_min = excluded.short_break_min,
      long_break_min = excluded.long_break_min,
      sessions_total = excluded.sessions_total,
      sessions_per_long_break = excluded.sessions_per_long_break,
      mute_alerts = excluded.mute_alerts
  `).run(Object.assign({ user_id: userId }, s));
  return getSettings(db, userId);
}

function phaseLengthMs(settings, phase) {
  if (phase === 'focus') return minToMs(settings.focus_min);
  if (phase === 'short_break') return minToMs(settings.short_break_min);
  return minToMs(settings.long_break_min);
}

// ── small helpers ───────────────────────────────────────────────────────────

function parseSkipped(run) {
  try {
    const a = JSON.parse(run.skipped_json || '[]');
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

function parseRunSettings(run) {
  try { return JSON.parse(run.settings_json || '{}'); } catch { return {}; }
}

function uncheckedTasks(db, goalId) {
  return db.prepare(
    'SELECT id, title, position FROM tasks WHERE goal_id = ? AND done_at_ms IS NULL ORDER BY position, id'
  ).all(goalId);
}

// Order a list of tasks so skipped ones come after the rest, in list order.
function orderQueue(tasks, skippedIds) {
  const unskipped = tasks.filter(t => !skippedIds.includes(t.id));
  const skipped = tasks.filter(t => skippedIds.includes(t.id));
  return unskipped.concat(skipped);
}

// The run queue: the goal's unchecked tasks in list order, with skipped tasks
// moved to the end.
function runQueue(db, run) {
  if (!run.goal_id) return [];
  return orderQueue(uncheckedTasks(db, run.goal_id), parseSkipped(run));
}

// Next task in list order after `currentId`, wrapping around. Used after a
// task is ticked from the checklist.
function nextAfterPosition(db, goalId, skippedIds, currentId) {
  const ordered = orderQueue(uncheckedTasks(db, goalId), skippedIds);
  if (ordered.length === 0) return null;
  if (!currentId) return ordered[0];
  const cur = db.prepare('SELECT position FROM tasks WHERE id = ?').get(currentId);
  if (!cur) return ordered[0];
  const after = ordered.filter(t => t.position > cur.position);
  return after.length ? after[0] : ordered[0];
}

// Next entry in `ordered` after `currentId` in the order `prevOrdered` had.
function nextInOrder(ordered, prevOrdered, currentId) {
  if (ordered.length === 0) return null;
  const ids = prevOrdered.map(t => t.id);
  const start = ids.indexOf(currentId);
  if (start === -1) return ordered[0];
  for (let step = 1; step <= ids.length; step++) {
    const cand = ids[(start + step) % ids.length];
    if (cand === currentId) continue;
    const found = ordered.find(t => t.id === cand);
    if (found) return found;
  }
  return ordered[0];
}

function getActiveRun(db, userId) {
  return db.prepare('SELECT * FROM study_runs WHERE user_id = ? AND ended_at IS NULL').get(userId);
}

function getRunById(db, userId, id) {
  return db.prepare('SELECT * FROM study_runs WHERE id = ? AND user_id = ?').get(id, userId);
}

// The most recent run that ended at or after `since`. Used by the run screen to
// show the summary when a run was ended by the background job (sessions_done,
// idle) rather than by an action it made itself.
function getRecentlyEndedRun(db, userId, since) {
  return db.prepare(`
    SELECT * FROM study_runs
    WHERE user_id = ? AND ended_at IS NOT NULL AND ended_at >= ?
    ORDER BY ended_at DESC LIMIT 1
  `).get(userId, since);
}

function openSession(db, run, taskId, now) {
  const kind = run.mode === 'marathon' ? 'marathon' : 'focus';
  db.prepare(`
    INSERT INTO sessions (user_id, start_ms, end_ms, run_id, goal_id, task_id, kind, completed)
    VALUES (?, ?, NULL, ?, ?, ?, ?, 0)
  `).run(run.user_id, now, run.id, run.goal_id, taskId, kind);
}

function closeOpenSession(db, runId, endMs, completed) {
  return db.prepare(
    'UPDATE sessions SET end_ms = ?, completed = ? WHERE run_id = ? AND end_ms IS NULL'
  ).run(endMs, completed ? 1 : 0, runId).changes;
}

// Total focused time on a run: the sum of its session rows (an open row counts
// up to `now`). For a marathon this is also the stopwatch value.
function runFocusMs(db, run, now) {
  return db.prepare(`
    SELECT COALESCE(SUM(MAX(0, COALESCE(end_ms, ?) - start_ms)), 0) AS ms
    FROM sessions WHERE run_id = ?
  `).get(now, run.id).ms;
}

// Tasks of the run's goal that were ticked after the run started.
function tasksFinishedInRun(db, run) {
  if (!run.goal_id) return 0;
  return db.prepare(`
    SELECT COUNT(*) AS c FROM tasks
    WHERE goal_id = ? AND user_id = ? AND done_at_ms IS NOT NULL AND done_at_ms >= ?
  `).get(run.goal_id, run.user_id, run.created_at).c;
}

// ── public representation ───────────────────────────────────────────────────

function runStateOf(run) {
  if (run.mode === 'marathon') {
    if (run.status === 'running') return 'marathon';
    if (run.status === 'paused') return 'marathon_paused';
    return null;
  }
  if (run.status === 'running') return run.phase === 'focus' ? 'focus' : 'break';
  if (run.status === 'paused') return 'paused';
  if (run.status === 'waiting') return 'waiting';
  return null; // ready / ended
}

function sessionNoOf(run, settings) {
  if (run.mode === 'marathon') return null;
  const total = settings.sessions_total || DEFAULTS.sessions_total;
  const n = run.phase === 'focus' ? run.focus_done + 1 : run.focus_done;
  return Math.min(n, total);
}

// The small set of fields other group members may see. Never goal or task
// names. Returns null when there is nothing live to show (no run, or a
// Pomodoro that has been created but not started).
function publicRunState(db, userId) {
  const run = getActiveRun(db, userId);
  if (!run || run.status === 'ready') return null;
  const settings = parseRunSettings(run);
  return {
    mode: run.mode,
    run_state: runStateOf(run),
    session_no: sessionNoOf(run, settings),
    sessions_total: run.mode === 'marathon' ? null : (settings.sessions_total || DEFAULTS.sessions_total),
    phase_ends_ms: run.status === 'running' ? run.phase_ends_ms : null,
  };
}

// The full run view for the owner (includes goal/task names).
function runView(db, run, now) {
  if (!run) return null;
  const settings = run.mode === 'pomodoro'
    ? Object.assign({}, DEFAULTS, parseRunSettings(run))
    : null;
  const goal = run.goal_id
    ? db.prepare('SELECT id, title FROM goals WHERE id = ?').get(run.goal_id)
    : null;
  const task = run.task_id
    ? db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(run.task_id)
    : null;
  const queue = run.goal_id ? runQueue(db, run) : [];
  const total = settings ? (settings.sessions_total || DEFAULTS.sessions_total) : null;

  const view = {
    id: run.id,
    mode: run.mode,
    status: run.status,
    phase: run.phase,
    focus_done: run.focus_done,
    sessions_total: run.mode === 'marathon' ? null : total,
    session_no: sessionNoOf(run, settings || DEFAULTS),
    run_state: runStateOf(run),
    phase_started_ms: run.phase_started_ms,
    phase_ends_ms: run.status === 'running' ? run.phase_ends_ms : null,
    remaining_ms: run.remaining_ms,
    goal_id: run.goal_id,
    goal: goal ? { id: goal.id, title: goal.title } : null,
    task_id: run.task_id,
    task: task ? { id: task.id, title: task.title } : null,
    tasks_left: queue.map(t => ({ id: t.id, title: t.title })),
    skipped_ids: parseSkipped(run),
    version: run.version,
    created_at: run.created_at,
    ended_at: run.ended_at,
    end_reason: run.end_reason,
    settings,
    focus_ms: runFocusMs(db, run, now),
    tasks_finished: tasksFinishedInRun(db, run),
    server_now_ms: now,
  };
  if (run.mode === 'marathon') view.elapsed_ms = view.focus_ms;
  return view;
}

// ── result helpers ──────────────────────────────────────────────────────────

function notFound() { return { ok: false, status: 404, error: 'no active run' }; }

function checkVersion(db, run, version, now) {
  if (version === undefined || version === null) return null; // internal callers
  if (Number(version) !== run.version) {
    return { ok: false, status: 409, error: 'stale version', run: runView(db, run, now) };
  }
  return null;
}

function done(db, run, now) {
  return { ok: true, run: runView(db, run, now) };
}

// ── actions ─────────────────────────────────────────────────────────────────

// Create a run. `goalId`/`taskId` are optional: without them it is a quick
// run ("free study"). A task must be an unchecked task of the given goal.
function createRun(db, userId, { mode, goalId, taskId }, now) {
  if (mode !== 'pomodoro' && mode !== 'marathon') {
    return { ok: false, status: 400, error: 'mode must be pomodoro or marathon' };
  }

  const active = getActiveRun(db, userId);
  if (active) return { ok: false, status: 409, error: 'run_active', run: runView(db, active, now) };

  let goal = null;
  let task = null;
  if (goalId !== undefined && goalId !== null) {
    goal = db.prepare('SELECT id, title, archived_at FROM goals WHERE id = ? AND user_id = ?').get(goalId, userId);
    if (!goal || goal.archived_at) return { ok: false, status: 404, error: 'goal not found' };

    const queue = uncheckedTasks(db, goal.id);
    if (queue.length === 0) return { ok: false, status: 400, error: 'goal has no unchecked tasks' };
    if (taskId !== undefined && taskId !== null) {
      task = queue.find(t => t.id === Number(taskId));
      if (!task) return { ok: false, status: 400, error: 'task is not an unchecked task of this goal' };
    } else {
      task = queue[0];
    }
  } else if (taskId !== undefined && taskId !== null) {
    return { ok: false, status: 400, error: 'task given without a goal' };
  }

  const settings = getSettings(db, userId);
  const settingsJson = mode === 'pomodoro' ? JSON.stringify({
    focus_min: settings.focus_min,
    short_break_min: settings.short_break_min,
    long_break_min: settings.long_break_min,
    sessions_total: settings.sessions_total,
    sessions_per_long_break: settings.sessions_per_long_break,
  }) : '';

  const status = mode === 'marathon' ? 'running' : 'ready';
  const phaseEnds = mode === 'marathon' ? null : now + phaseLengthMs(settings, 'focus');
  const remaining = mode === 'marathon' ? null : phaseLengthMs(settings, 'focus');

  const id = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO study_runs
        (user_id, goal_id, task_id, mode, status, phase, phase_index, phase_started_ms,
         phase_ends_ms, remaining_ms, focus_done, settings_json, skipped_json, version, created_at)
      VALUES (?, ?, ?, ?, ?, 'focus', 0, ?, ?, ?, 0, ?, '[]', 1, ?)
    `).run(userId, goal ? goal.id : null, task ? task.id : null, mode, status,
      now, phaseEnds, remaining, settingsJson, now);

    if (mode === 'marathon') {
      const run = getRunById(db, userId, info.lastInsertRowid);
      openSession(db, run, task ? task.id : null, now);
    }
    return info.lastInsertRowid;
  })();

  return done(db, getRunById(db, userId, id), now);
}

// Start from ready, resume from paused, or begin the next phase from waiting.
function startRun(db, userId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;
  if (run.status === 'running') return done(db, run, now); // idempotent, no bump
  if (run.status === 'ended') return notFound();

  if (run.mode === 'marathon') {
    if (run.status !== 'paused') return { ok: false, status: 400, error: 'marathon cannot be started here' };
    db.transaction(() => {
      db.prepare(`
        UPDATE study_runs SET status = 'running', phase = 'focus', phase_started_ms = ?,
          phase_ends_ms = NULL, remaining_ms = NULL, version = version + 1 WHERE id = ?
      `).run(now, run.id);
      openSession(db, run, run.task_id, now);
    })();
    return done(db, getRunById(db, userId, run.id), now);
  }

  const settings = getSettings(db, userId);
  const lengthMs = run.status === 'paused' && run.remaining_ms != null
    ? run.remaining_ms
    : phaseLengthMs(settings, run.phase);

  db.transaction(() => {
    db.prepare(`
      UPDATE study_runs SET status = 'running', phase_started_ms = ?, phase_ends_ms = ?,
        remaining_ms = NULL, version = version + 1 WHERE id = ?
    `).run(now, now + lengthMs, run.id);
    if (run.phase === 'focus') openSession(db, run, run.task_id, now);
  })();
  return done(db, getRunById(db, userId, run.id), now);
}

function pauseRun(db, userId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;
  if (run.status !== 'running') return { ok: false, status: 400, error: 'run is not running' };

  const remaining = run.phase_ends_ms != null ? Math.max(0, run.phase_ends_ms - now) : null;
  db.transaction(() => {
    closeOpenSession(db, run.id, now, false);
    db.prepare(`
      UPDATE study_runs SET status = 'paused', phase_started_ms = ?, phase_ends_ms = NULL,
        remaining_ms = ?, version = version + 1 WHERE id = ?
    `).run(now, remaining, run.id);
  })();
  return done(db, getRunById(db, userId, run.id), now);
}

// Mark the current task done and move on to the next unchecked task. Ends the
// run with goal_done when it was the last one.
function taskFinished(db, userId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;
  if (!run.goal_id || !run.task_id) return { ok: false, status: 400, error: 'this run has no tasks' };

  const finishedId = run.task_id;
  const prevOrdered = runQueue(db, run);
  const skipped = parseSkipped(run).filter(id => id !== finishedId);

  db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ? AND goal_id = ? AND user_id = ?')
    .run(now, finishedId, run.goal_id, userId);

  const ordered = orderQueue(uncheckedTasks(db, run.goal_id), skipped);
  const next = ordered.length ? nextInOrder(ordered, prevOrdered, finishedId) : null;

  if (!next) {
    db.transaction(() => {
      closeOpenSession(db, run.id, now, false);
      db.prepare(`
        UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'goal_done',
          phase_ends_ms = NULL, remaining_ms = NULL, skipped_json = ?, version = version + 1
        WHERE id = ?
      `).run(now, JSON.stringify(skipped), run.id);
    })();
    return Object.assign(done(db, getRunById(db, userId, run.id), now), { ended: 'goal_done' });
  }

  db.transaction(() => {
    closeOpenSession(db, run.id, now, false);
    if (run.status === 'running') openSession(db, run, next.id, now);
    db.prepare(`
      UPDATE study_runs SET task_id = ?, skipped_json = ?, undo_json = ?, version = version + 1
      WHERE id = ?
    `).run(next.id, JSON.stringify(skipped),
      JSON.stringify({ action: 'finished', task_id: finishedId, at: now }), run.id);
  })();
  return Object.assign(done(db, getRunById(db, userId, run.id), now), { undone_task: finishedId });
}

// Leave the current task unchecked and move on. Skipped tasks come back after
// the others.
function skipTask(db, userId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;
  if (!run.goal_id || !run.task_id) return { ok: false, status: 400, error: 'this run has no tasks' };

  const prevOrdered = runQueue(db, run);
  if (prevOrdered.length <= 1) return Object.assign(done(db, run, now), { only_task: true });

  const skipped = parseSkipped(run);
  if (!skipped.includes(run.task_id)) skipped.push(run.task_id);
  const ordered = orderQueue(uncheckedTasks(db, run.goal_id), skipped);
  const next = nextInOrder(ordered, prevOrdered, run.task_id);

  db.transaction(() => {
    closeOpenSession(db, run.id, now, false);
    if (run.status === 'running') openSession(db, run, next.id, now);
    db.prepare(`
      UPDATE study_runs SET task_id = ?, skipped_json = ?, undo_json = ?, version = version + 1
      WHERE id = ?
    `).run(next.id, JSON.stringify(skipped),
      JSON.stringify({ action: 'skipped', task_id: run.task_id, at: now }), run.id);
  })();
  return done(db, getRunById(db, userId, run.id), now);
}

// Switch the current task by hand (from the "Tasks left" sheet).
function switchTask(db, userId, taskId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;
  if (!run.goal_id) return { ok: false, status: 400, error: 'this run has no tasks' };

  const task = db.prepare(
    'SELECT id FROM tasks WHERE id = ? AND goal_id = ? AND user_id = ? AND done_at_ms IS NULL'
  ).get(taskId, run.goal_id, userId);
  if (!task) return { ok: false, status: 400, error: 'task is not an unchecked task of this goal' };

  const skipped = parseSkipped(run).filter(id => id !== task.id);
  db.transaction(() => {
    closeOpenSession(db, run.id, now, false);
    if (run.status === 'running') openSession(db, run, task.id, now);
    db.prepare(`
      UPDATE study_runs SET task_id = ?, skipped_json = ?, undo_json = '', version = version + 1
      WHERE id = ?
    `).run(task.id, JSON.stringify(skipped), run.id);
  })();
  return done(db, getRunById(db, userId, run.id), now);
}

// Undo the last task-finished or skip.
function undo(db, userId, version, now) {
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;

  let info = null;
  try { info = JSON.parse(run.undo_json || ''); } catch { info = null; }
  if (!info || !info.task_id) return { ok: false, status: 400, error: 'nothing to undo' };

  const task = db.prepare(
    'SELECT id FROM tasks WHERE id = ? AND goal_id = ? AND user_id = ?'
  ).get(info.task_id, run.goal_id, userId);
  if (!task) return { ok: false, status: 400, error: 'nothing to undo' };

  const skipped = parseSkipped(run).filter(id => id !== task.id);
  db.transaction(() => {
    if (info.action === 'finished') {
      db.prepare('UPDATE tasks SET done_at_ms = NULL WHERE id = ?').run(task.id);
    }
    closeOpenSession(db, run.id, now, false);
    if (run.status === 'running') openSession(db, run, task.id, now);
    db.prepare(`
      UPDATE study_runs SET task_id = ?, skipped_json = ?, undo_json = '', version = version + 1
      WHERE id = ?
    `).run(task.id, JSON.stringify(skipped), run.id);
  })();
  return done(db, getRunById(db, userId, run.id), now);
}

// End the run. Time studied so far is kept and tasks are left exactly as they
// are. `opts.endMs` lets the old group Stop route close at a chosen time.
function quitRun(db, userId, version, now, opts) {
  opts = opts || {};
  const run = getActiveRun(db, userId);
  if (!run) return notFound();
  const stale = checkVersion(db, run, version, now);
  if (stale) return stale;

  const endMs = opts.endMs != null ? opts.endMs : now;
  db.transaction(() => {
    closeOpenSession(db, run.id, endMs, false);
    db.prepare(`
      UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'quit',
        phase_ends_ms = NULL, remaining_ms = NULL, version = version + 1 WHERE id = ?
    `).run(endMs, run.id);
  })();
  return done(db, getRunById(db, userId, run.id), endMs);
}

// ── checklist / goal hooks ──────────────────────────────────────────────────

// Called after a task is ticked/unticked or deleted. If the run's current task
// is gone or done, move to the next unchecked task, or end with goal_done.
function reconcileRun(db, userId, now) {
  const run = getActiveRun(db, userId);
  if (!run || !run.goal_id) return null;

  const skipped = parseSkipped(run).filter(id => {
    const t = db.prepare('SELECT id, done_at_ms FROM tasks WHERE id = ?').get(id);
    return !!t && t.done_at_ms == null;
  });

  let currentOk = false;
  if (run.task_id) {
    const t = db.prepare('SELECT id, done_at_ms FROM tasks WHERE id = ?').get(run.task_id);
    currentOk = !!t && t.done_at_ms == null;
  }

  const skippedJson = JSON.stringify(skipped);
  if (currentOk && skippedJson === run.skipped_json) return null;

  if (!currentOk) {
    const next = nextAfterPosition(db, run.goal_id, skipped, run.task_id);
    if (!next) {
      db.transaction(() => {
        closeOpenSession(db, run.id, now, false);
        db.prepare(`
          UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'goal_done',
            phase_ends_ms = NULL, remaining_ms = NULL, skipped_json = ?, version = version + 1
          WHERE id = ?
        `).run(now, skippedJson, run.id);
      })();
      return { run: getRunById(db, userId, run.id), ended: 'goal_done' };
    }
    db.transaction(() => {
      closeOpenSession(db, run.id, now, false);
      if (run.status === 'running') openSession(db, run, next.id, now);
      db.prepare(`
        UPDATE study_runs SET task_id = ?, skipped_json = ?, version = version + 1 WHERE id = ?
      `).run(next.id, skippedJson, run.id);
    })();
    return { run: getRunById(db, userId, run.id) };
  }

  // Current task is fine; only the skipped list needed tidying.
  db.prepare('UPDATE study_runs SET skipped_json = ?, version = version + 1 WHERE id = ?')
    .run(skippedJson, run.id);
  return { run: getRunById(db, userId, run.id) };
}

// Called before a goal is archived or deleted.
function onGoalRemoved(db, userId, goalId, now) {
  const run = getActiveRun(db, userId);
  if (!run || run.goal_id !== Number(goalId)) return null;
  db.transaction(() => {
    closeOpenSession(db, run.id, now, false);
    db.prepare(`
      UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'goal_removed',
        phase_ends_ms = NULL, remaining_ms = NULL, version = version + 1 WHERE id = ?
    `).run(now, run.id);
  })();
  return getRunById(db, userId, run.id);
}

// ── background advancing ────────────────────────────────────────────────────

// A function called to send a Push notification: (userId, title, body, url).
// Set by studyRuns.js during startup. If null, no pushes are sent but the
// notified_key is still marked, so pushes are never double-sent later.
let sendPushFn = null;
function setSendPush(fn) { sendPushFn = fn; }

// Hook for Study step 6 (notifications). Called when a Pomodoro phase ends.
// `event` is 'focus_done' | 'break_done' | 'sessions_done'. Pushes are sent at
// most once per phase, keyed by notified_key = run_id + ':' + phase_prefix + ':' + phase_index.
// A failed push is logged (via the sending side) and never breaks the tick.
function onPhaseEnd(db, runId, event, now) {
  const run = db.prepare('SELECT * FROM study_runs WHERE id = ?').get(runId);
  if (!run) return;

  var prefix, notif;
  if (event === 'focus_done') {
    prefix = 'F';
    notif = { title: 'Pomodoro', body: 'Focus session done. Time for a break.' };
  } else if (event === 'break_done') {
    prefix = 'B';
    notif = { title: 'Pomodoro', body: 'Break over. Ready for the next session?' };
  } else if (event === 'sessions_done') {
    prefix = 'D';
    notif = { title: 'Pomodoro', body: 'All sessions done. Nice work.' };
  } else return;

  var expectedKey = run.id + ':' + prefix + ':' + run.phase_index;
  if (run.notified_key === expectedKey) return; // already sent

  if (sendPushFn && notif) {
    try { sendPushFn(run.user_id, notif.title, notif.body, '/study/run', 'phase_end'); }
    catch (_) { /* log is the caller's responsibility */ }
  }
  db.prepare('UPDATE study_runs SET notified_key = ? WHERE id = ?').run(expectedKey, runId);
}

function advanceFocus(db, run, now) {
  const settings = parseRunSettings(run);
  const endAt = run.phase_ends_ms;
  const focusDone = run.focus_done + 1;
  const total = settings.sessions_total || DEFAULTS.sessions_total;
  const perLong = settings.sessions_per_long_break || DEFAULTS.sessions_per_long_break;

  if (focusDone >= total) {
    db.transaction(() => {
      closeOpenSession(db, run.id, endAt, true);
      db.prepare(`
        UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'sessions_done',
          focus_done = ?, phase_index = ?, phase_ends_ms = NULL, remaining_ms = NULL,
          version = version + 1 WHERE id = ?
      `).run(endAt, focusDone, focusDone, run.id);
    })();
    onPhaseEnd(db, run.id, 'sessions_done', now);
    return;
  }

  const nextPhase = (focusDone % perLong === 0) ? 'long_break' : 'short_break';
  const lengthMs = phaseLengthMs(getSettings(db, run.user_id), nextPhase);
  db.transaction(() => {
    closeOpenSession(db, run.id, endAt, true);
    db.prepare(`
      UPDATE study_runs SET status = 'waiting', phase = ?, phase_started_ms = ?, phase_ends_ms = NULL,
        remaining_ms = ?, focus_done = ?, phase_index = ?, version = version + 1 WHERE id = ?
    `).run(nextPhase, endAt, lengthMs, focusDone, focusDone, run.id);
  })();
  onPhaseEnd(db, run.id, 'focus_done', now);
}

function advanceBreak(db, run, now) {
  const endAt = run.phase_ends_ms;
  const lengthMs = phaseLengthMs(getSettings(db, run.user_id), 'focus');
  db.prepare(`
    UPDATE study_runs SET status = 'waiting', phase = 'focus', phase_started_ms = ?,
      phase_ends_ms = NULL, remaining_ms = ?, version = version + 1 WHERE id = ?
  `).run(endAt, lengthMs, run.id);
  onPhaseEnd(db, run.id, 'break_done', now);
}

function endIdle(db, run, now) {
  db.prepare(`
    UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'idle',
      phase_ends_ms = NULL, remaining_ms = NULL, version = version + 1 WHERE id = ?
  `).run(now, run.id);
}

// Safety cap (Study spec Part 3): a still-open marathon is closed after
// MAX_SESSION_HOURS. Kept as an explicit call so the legacy cleanup in
// server/study.js can end the run as well as the session row.
function endForMaxSession(db, userId, endMs) {
  const run = getActiveRun(db, userId);
  if (!run) return null;
  db.transaction(() => {
    closeOpenSession(db, run.id, endMs, false);
    db.prepare(`
      UPDATE study_runs SET status = 'ended', ended_at = ?, end_reason = 'idle',
        phase_ends_ms = NULL, remaining_ms = NULL, version = version + 1 WHERE id = ?
    `).run(endMs, run.id);
  })();
  return getRunById(db, userId, run.id);
}

// Advance every running phase whose end time has passed, and end every run
// that has been paused or waiting longer than RUN_IDLE_HOURS. Returns the list
// of user ids whose run changed, so the caller can broadcast.
//
// This is also the "restart" path: overdue phases are advanced on the first
// tick and their sessions are closed at the original phase end time, not at the
// restart time.
function advanceRuns(db, now) {
  const changed = new Set();

  const due = db.prepare(
    "SELECT * FROM study_runs WHERE status = 'running' AND phase_ends_ms IS NOT NULL AND phase_ends_ms <= ?"
  ).all(now);
  for (const run of due) {
    if (run.phase === 'focus') advanceFocus(db, run, now);
    else advanceBreak(db, run, now);
    changed.add(run.user_id);
  }

  const idleBefore = now - idleMs();
  const idle = db.prepare(`
    SELECT * FROM study_runs
    WHERE ended_at IS NULL AND status IN ('paused', 'waiting')
      AND phase_started_ms IS NOT NULL AND phase_started_ms <= ?
  `).all(idleBefore);
  for (const run of idle) {
    endIdle(db, run, now);
    changed.add(run.user_id);
  }

  return Array.from(changed);
}

module.exports = {
  DEFAULTS,
  RANGES,
  SETTING_KEYS,
  setSendPush,
  idleMs,
  getSettings,
  validateSettings,
  saveSettings,
  getActiveRun,
  getRunById,
  getRecentlyEndedRun,
  publicRunState,
  runView,
  createRun,
  startRun,
  pauseRun,
  taskFinished,
  skipTask,
  switchTask,
  undo,
  quitRun,
  reconcileRun,
  onGoalRemoved,
  advanceRuns,
  endForMaxSession,
};
