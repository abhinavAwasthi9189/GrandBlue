#!/usr/bin/env node
// test-runs.js — Study step 3 checks (the run engine).
// Usage: node scripts/test-runs.js [baseUrl]
//
// Two halves:
//  1. Engine tests: drive server/runEngine.js directly with a FAKE CLOCK against
//     a throw-away copy of the schema, so time can be moved forward without
//     waiting and without touching the real data.
//  2. HTTP/WebSocket tests: the routes, version conflicts, cross-user access,
//     the group page's start/stop delegation and the group state fields, against
//     a running server (default http://127.0.0.1:3000).
//
// Reads SIGNUP_CODE from env. Start the server with the new code first.

process.env.RUN_IDLE_HOURS = process.env.RUN_IDLE_HOURS || '1';

const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const WebSocket = require('ws');
const runEngine = require('../server/runEngine');

const BASE = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/$/, '');
const SIGNUP_CODE = process.env.SIGNUP_CODE || '65667273';
const DB_PATH = process.env.ABS_DB || path.join(__dirname, '..', 'data', 'abs.db');
const TMP_DB = path.join(os.tmpdir(), 'abs-test-runs-' + process.pid + '.db');
const RND = crypto.randomBytes(3).toString('hex');
const MIN = 60000;
const HOUR = 3600000;

let NOW = 1_700_000_000_000; // fake clock for the engine half

// ── harness ──────────────────────────────────────────────────────────────────

let passed = 0, failed = 0;

async function test(label, fn) {
  try {
    const ok = await fn();
    if (ok === true) { console.log('  PASS', label); passed++; }
    else { console.log('  FAIL', label); failed++; }
  } catch (err) {
    console.log('  FAIL', label + ':', err.message);
    failed++;
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// ── engine half ──────────────────────────────────────────────────────────────

// Copy the live schema (tables + indexes) into a temp file so the engine tests
// never touch the real database.
function buildTempDb() {
  const src = new Database(DB_PATH, { readonly: true });
  const objects = src.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"
  ).all();
  src.close();

  const tmp = new Database(TMP_DB);
  tmp.pragma('foreign_keys = ON');
  for (const o of objects) tmp.exec(o.sql);
  // Make sure the additive Study-step-3 column is present even if the live
  // database predates the migration.
  try { tmp.exec("ALTER TABLE study_runs ADD COLUMN undo_json TEXT NOT NULL DEFAULT ''"); } catch (e) {}
  return tmp;
}

let db = buildTempDb();

function newUser() {
  const name = 'eng_' + crypto.randomBytes(4).toString('hex');
  return db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run(name, 'x', NOW).lastInsertRowid;
}

function insertGoal(userId, title) {
  return db.prepare('INSERT INTO goals (user_id, title, created_at) VALUES (?, ?, ?)')
    .run(userId, title, NOW).lastInsertRowid;
}

function insertTask(goalId, userId, title, position) {
  return db.prepare('INSERT INTO tasks (goal_id, user_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(goalId, userId, title, position, NOW).lastInsertRowid;
}

function defaultSettings(over) {
  return Object.assign({
    focus_min: 25, short_break_min: 5, long_break_min: 15,
    sessions_total: 4, sessions_per_long_break: 4,
  }, over || {});
}

function sessionsFor(runId) {
  return db.prepare('SELECT * FROM sessions WHERE run_id = ? ORDER BY id').all(runId);
}

function totalMsFor(runId, at) {
  return db.prepare(
    'SELECT COALESCE(SUM(MAX(0, COALESCE(end_ms, ?) - start_ms)), 0) AS ms FROM sessions WHERE run_id = ?'
  ).get(at === undefined ? NOW : at, runId).ms;
}

async function engineTests() {
  console.log('── Engine (fake clock) ───────────────────────────────');

  await test('a full 2-session Pomodoro cycle ends with sessions_done', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings({ sessions_total: 2 }));
    let now = NOW;

    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    assert(res.ok && res.run.status === 'ready' && res.run.phase === 'focus', 'ready focus');

    res = runEngine.startRun(db, uid, res.run.version, now);
    assert(res.run.status === 'running' && res.run.phase === 'focus', 'running focus 1');
    const end1 = res.run.phase_ends_ms;
    assert(end1 === now + 25 * MIN, 'focus 1 length is 25m');

    // Phase ends with nobody calling the API.
    runEngine.advanceRuns(db, end1 + 1000);
    let run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'waiting' && run.phase === 'short_break', 'waiting for short break');
    assert(run.focus_done === 1, 'focus_done = 1');
    let rows = sessionsFor(run.id);
    assert(rows.length === 1 && rows[0].end_ms === end1 && rows[0].completed === 1, 'focus row closed at phase end, completed');

    now = end1 + 1000;
    runEngine.startRun(db, uid, run.version, now);
    run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'running' && run.phase === 'short_break', 'short break running');

    const endBreak = run.phase_ends_ms;
    runEngine.advanceRuns(db, endBreak + 1000);
    run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'waiting' && run.phase === 'focus', 'waiting for focus 2');

    now = endBreak + 1000;
    runEngine.startRun(db, uid, run.version, now);
    run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'running' && run.phase === 'focus', 'focus 2 running');

    runEngine.advanceRuns(db, run.phase_ends_ms + 1000);
    assert(runEngine.getActiveRun(db, uid) === undefined, 'run ended after last session');
    const ended = db.prepare('SELECT * FROM study_runs WHERE user_id = ?').get(uid);
    assert(ended.end_reason === 'sessions_done' && ended.focus_done === 2, 'ended sessions_done, 2 focus done');
    return true;
  });

  await test('a long break comes after N focus sessions', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings({ sessions_total: 4, sessions_per_long_break: 2 }));
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now); // focus 1 running

    // Focus 1 ends -> short break (1 is not a multiple of 2).
    now = res.run.phase_ends_ms + 1;
    runEngine.advanceRuns(db, now);
    let run = runEngine.getActiveRun(db, uid);
    assert(run.phase === 'short_break' && run.status === 'waiting', 'first break is short, got ' + run.phase);

    // Start the short break, let it end -> waiting for focus 2.
    res = runEngine.startRun(db, uid, run.version, now);
    assert(res.run.status === 'running' && res.run.phase === 'short_break', 'break running');
    now = res.run.phase_ends_ms + 1;
    runEngine.advanceRuns(db, now);
    run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'waiting' && run.phase === 'focus', 'waiting for focus 2');

    // Focus 2 ends -> long break (2 is a multiple of 2).
    res = runEngine.startRun(db, uid, run.version, now);
    now = res.run.phase_ends_ms + 1;
    runEngine.advanceRuns(db, now);
    run = runEngine.getActiveRun(db, uid);
    assert(run.phase === 'long_break' && run.focus_done === 2, 'long break after 2 focus, got ' + run.phase);
    return true;
  });

  await test('pause and resume count only the studied stretches', () => {
    const uid = newUser();
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon' }, now);
    const runId = res.run.id;

    now += 10 * MIN;
    res = runEngine.pauseRun(db, uid, res.run.version, now);
    assert(res.run.status === 'paused', 'paused');
    const afterPause = res.run.elapsed_ms;
    assert(afterPause === 10 * MIN, 'elapsed after pause is 10m, got ' + afterPause);

    now += 5 * MIN; // paused time must not count
    res = runEngine.startRun(db, uid, res.run.version, now);
    assert(res.run.status === 'running', 'resumed');

    now += 10 * MIN;
    res = runEngine.quitRun(db, uid, res.run.version, now);
    assert(res.run.elapsed_ms === 20 * MIN, 'elapsed after resume is 20m, got ' + res.run.elapsed_ms);

    const rows = sessionsFor(runId);
    assert(rows.length === 2, 'two session rows, got ' + rows.length);
    assert(rows[0].end_ms - rows[0].start_ms === 10 * MIN, 'first stretch 10m');
    assert(rows[1].end_ms - rows[1].start_ms === 10 * MIN, 'second stretch 10m');
    return true;
  });

  await test('waiting time is never counted', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    const runId = res.run.id;
    const end1 = res.run.phase_ends_ms;

    // Sit in waiting for 40 minutes.
    now = end1 + 40 * MIN;
    runEngine.advanceRuns(db, now);
    const run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'waiting', 'waiting');
    assert(totalMsFor(runId, now) === 25 * MIN, 'only the 25m focus counted, got ' + totalMsFor(runId, now));
    return true;
  });

  await test('quitting mid-focus keeps the part already studied', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    const runId = res.run.id;
    now += 7 * MIN;
    res = runEngine.quitRun(db, uid, res.run.version, now);
    assert(res.run.status === 'ended' && res.run.end_reason === 'quit', 'ended quit');
    const rows = sessionsFor(runId);
    assert(rows.length === 1 && rows[0].end_ms - rows[0].start_ms === 7 * MIN, 'partial 7m kept');
    assert(rows[0].completed === 0, 'partial focus is not completed');
    return true;
  });

  await test('no heartbeat is needed for a phase to end', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    const runId = res.run.id;
    // Nobody touches the API; the background job is the only actor.
    runEngine.advanceRuns(db, res.run.phase_ends_ms + 1);
    const run = runEngine.getActiveRun(db, uid);
    assert(run.status === 'waiting' && run.focus_done === 1, 'advanced without a heartbeat');
    const rows = sessionsFor(runId);
    assert(rows[0].last_heartbeat_ms == null, 'heartbeat never written');
    return true;
  });

  await test('a phase that ended while the phone was asleep is advanced later', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    const runId = res.run.id;
    const end = res.run.phase_ends_ms;
    // "Wake up" 3 hours later.
    runEngine.advanceRuns(db, end + 3 * HOUR);
    const rows = sessionsFor(runId);
    assert(rows[0].end_ms === end, 'session closed at the original end, not the wake time');
    return true;
  });

  await test('finishing the last task ends a run with goal_done', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'One task');
    insertTask(gid, uid, 'only', 0);
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, now);
    assert(res.ok && res.run.task, 'run has a task');
    now += MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    assert(res.ok && res.ended === 'goal_done', 'ended goal_done');
    assert(res.run.end_reason === 'goal_done', 'reason goal_done');
    const task = db.prepare('SELECT done_at_ms FROM tasks WHERE goal_id = ?').get(gid);
    assert(task.done_at_ms === now, 'task is done');
    return true;
  });

  await test('skip rotation wraps around and skipped tasks come back last', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Rotate');
    const a = insertTask(gid, uid, 'A', 0);
    const b = insertTask(gid, uid, 'B', 1);
    const c = insertTask(gid, uid, 'C', 2);
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, NOW);
    assert(res.run.task_id === a, 'starts at A');
    res = runEngine.skipTask(db, uid, res.run.version, NOW + MIN);
    assert(res.run.task_id === b, 'skip A -> B, got ' + res.run.task_id);
    res = runEngine.skipTask(db, uid, res.run.version, NOW + 2 * MIN);
    assert(res.run.task_id === c, 'skip B -> C');
    res = runEngine.skipTask(db, uid, res.run.version, NOW + 3 * MIN);
    assert(res.run.task_id === a, 'skip C -> wraps to A');
    assert(res.run.tasks_left.length === 3, 'all three still in the queue');
    return true;
  });

  await test('undo reverses a skip and a task-finished', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Undo');
    const a = insertTask(gid, uid, 'A', 0);
    const b = insertTask(gid, uid, 'B', 1);
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, NOW);
    res = runEngine.skipTask(db, uid, res.run.version, NOW + MIN);
    assert(res.run.task_id === b, 'skipped to B');
    res = runEngine.undo(db, uid, res.run.version, NOW + 2 * MIN);
    assert(res.run.task_id === a, 'undo brought A back');
    assert(!res.run.skipped_ids.includes(a), 'A is no longer skipped');

    res = runEngine.taskFinished(db, uid, res.run.version, NOW + 3 * MIN);
    assert(res.run.task_id === b, 'finished A -> B');
    assert(db.prepare('SELECT done_at_ms FROM tasks WHERE id = ?').get(a).done_at_ms != null, 'A is done');
    res = runEngine.undo(db, uid, res.run.version, NOW + 4 * MIN);
    assert(res.run.task_id === a, 'undo brought A back as current');
    assert(db.prepare('SELECT done_at_ms FROM tasks WHERE id = ?').get(a).done_at_ms == null, 'A is unchecked again');
    return true;
  });

  await test('a quick Pomodoro has no tasks and ends by sessions_done', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings({ sessions_total: 1 }));
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    assert(res.run.goal_id === null && res.run.task_id === null, 'quick run has no goal/task');
    res = runEngine.startRun(db, uid, res.run.version, now);
    runEngine.advanceRuns(db, res.run.phase_ends_ms + 1);
    const ended = db.prepare('SELECT * FROM study_runs WHERE user_id = ?').get(uid);
    assert(ended.end_reason === 'sessions_done', 'quick pomodoro ended by sessions');
    const rows = sessionsFor(ended.id);
    assert(rows[0].goal_id === null && rows[0].task_id === null && rows[0].kind === 'focus', 'quick focus row');
    return true;
  });

  await test('a quick marathon runs as a stopwatch and ends by quit', () => {
    const uid = newUser();
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon' }, now);
    assert(res.run.status === 'running', 'marathon starts running at once');
    assert(res.run.goal_id === null && res.run.task_id === null, 'quick marathon has no goal/task');
    assert(res.run.phase_ends_ms === null, 'no phase end');
    now += 42 * MIN;
    res = runEngine.quitRun(db, uid, res.run.version, now);
    assert(res.run.elapsed_ms === 42 * MIN, 'stopwatch elapsed 42m, got ' + res.run.elapsed_ms);
    const rows = sessionsFor(res.run.id);
    assert(rows[0].kind === 'marathon', 'kind is marathon');
    return true;
  });

  await test('a goal marathon handles task-finished, pause, skip and the last task', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Marathon goal');
    const a = insertTask(gid, uid, 'A', 0);
    const b = insertTask(gid, uid, 'B', 1);
    const c = insertTask(gid, uid, 'C', 2);
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, now);
    assert(res.run.task_id === a, 'starts at A');

    now += 5 * MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    assert(res.run.task_id === b, 'A done -> B');

    now += 5 * MIN;
    res = runEngine.pauseRun(db, uid, res.run.version, now);
    assert(res.run.status === 'paused' && res.run.run_state === 'marathon_paused', 'paused');
    now += 30 * MIN; // paused time not counted
    res = runEngine.startRun(db, uid, res.run.version, now);
    assert(res.run.status === 'running', 'resumed');

    now += 5 * MIN;
    res = runEngine.skipTask(db, uid, res.run.version, now);
    assert(res.run.task_id === c, 'B skipped -> C');

    // Finishing C brings the skipped B back.
    now += 5 * MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    assert(res.run.task_id === b, 'skipped B comes back after C');

    // Finishing the last unchecked task ends the run.
    now += 5 * MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    assert(res.ended === 'goal_done', 'last task ends the run');
    assert(res.run.elapsed_ms === 25 * MIN, 'elapsed 25m, got ' + res.run.elapsed_ms);
    return true;
  });

  await test('quit leaves every task exactly as it is', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Quit goal');
    const a = insertTask(gid, uid, 'A', 0);
    const b = insertTask(gid, uid, 'B', 1);
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, now);
    now += MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now); // A done, now B
    now += MIN;
    res = runEngine.quitRun(db, uid, res.run.version, now);
    assert(res.run.end_reason === 'quit', 'ended quit');
    assert(db.prepare('SELECT done_at_ms FROM tasks WHERE id = ?').get(a).done_at_ms != null, 'A stays done');
    assert(db.prepare('SELECT done_at_ms FROM tasks WHERE id = ?').get(b).done_at_ms == null, 'B stays unchecked');
    return true;
  });

  await test('restarting a goal uses only the unchecked tasks', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Restart goal');
    const a = insertTask(gid, uid, 'A', 0);
    insertTask(gid, uid, 'B', 1);
    insertTask(gid, uid, 'C', 2);
    // A was done earlier.
    db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ?').run(NOW - 1000, a);
    const res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, NOW);
    assert(res.ok, 'run created');
    assert(res.run.task.title === 'B', 'starts at the first unchecked task, got ' + res.run.task.title);
    assert(res.run.tasks_left.map(t => t.title).join(',') === 'B,C', 'queue is B,C');
    return true;
  });

  await test('a goal with no unchecked tasks cannot start a run', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'All done');
    const a = insertTask(gid, uid, 'A', 0);
    db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ?').run(NOW, a);
    const res = runEngine.createRun(db, uid, { mode: 'pomodoro', goalId: gid }, NOW);
    assert(!res.ok && res.status === 400, 'rejected');
    return true;
  });

  await test('a task change creates no gap and does not change the total', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'No gap');
    insertTask(gid, uid, 'A', 0);
    insertTask(gid, uid, 'B', 1);
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, now);
    const runId = res.run.id;
    now += 12 * MIN;
    const before = totalMsFor(runId, now);
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    const rows = sessionsFor(runId);
    assert(rows.length === 2, 'two rows');
    assert(rows[0].end_ms === now && rows[1].start_ms === now, 'no gap: close and open at the same instant');
    assert(totalMsFor(runId, now) === before, 'total unchanged by the task change');
    return true;
  });

  await test('ticking the current task from the checklist moves the run on', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Tick mid-run');
    const a = insertTask(gid, uid, 'A', 0);
    const b = insertTask(gid, uid, 'B', 1);
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, NOW);
    assert(res.run.task_id === a, 'starts at A');
    // The checklist ticks A (same as PATCH /api/tasks/:id {done:true}).
    db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ?').run(NOW + MIN, a);
    const changed = runEngine.reconcileRun(db, uid, NOW + MIN);
    assert(changed, 'run changed');
    assert(changed.run.task_id === b, 'moved off A to B, got ' + changed.run.task_id);

    // Tick the last unchecked task too -> the run ends.
    db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ?').run(NOW + 2 * MIN, b);
    const ended = runEngine.reconcileRun(db, uid, NOW + 2 * MIN);
    assert(ended && ended.ended === 'goal_done', 'ended goal_done');
    return true;
  });

  await test('a second run is rejected while one is active', () => {
    const uid = newUser();
    let res = runEngine.createRun(db, uid, { mode: 'marathon' }, NOW);
    assert(res.ok, 'first run created');
    const second = runEngine.createRun(db, uid, { mode: 'pomodoro' }, NOW);
    assert(!second.ok && second.status === 409 && second.error === 'run_active', 'second rejected with run_active');
    return true;
  });

  await test('a stale version is rejected (409) and a double tap does not act twice', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, NOW);
    const v = res.run.version;
    const started = runEngine.startRun(db, uid, v, NOW);
    assert(started.ok, 'first start works');
    const again = runEngine.startRun(db, uid, v, NOW);
    assert(!again.ok && again.status === 409, 'second start with the same version is 409');

    // Pause then a stale pause.
    const v2 = started.run.version;
    const paused = runEngine.pauseRun(db, uid, v2, NOW + MIN);
    assert(paused.ok, 'pause works');
    const stale = runEngine.pauseRun(db, uid, v2, NOW + 2 * MIN);
    assert(!stale.ok && stale.status === 409, 'stale pause is 409');
    return true;
  });

  await test('idle ends a paused run', () => {
    const uid = newUser();
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon' }, now);
    res = runEngine.pauseRun(db, uid, res.run.version, now);
    now += 2 * HOUR; // RUN_IDLE_HOURS is 1 in this test
    runEngine.advanceRuns(db, now);
    const ended = db.prepare('SELECT * FROM study_runs WHERE user_id = ?').get(uid);
    assert(ended.end_reason === 'idle', 'ended idle, got ' + ended.end_reason);
    return true;
  });

  await test('idle ends a waiting Pomodoro', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    now = res.run.phase_ends_ms + 1;
    runEngine.advanceRuns(db, now); // -> waiting
    now += 2 * HOUR;
    runEngine.advanceRuns(db, now);
    const ended = db.prepare('SELECT * FROM study_runs WHERE user_id = ?').get(uid);
    assert(ended.end_reason === 'idle', 'ended idle, got ' + ended.end_reason);
    return true;
  });

  await test('a run survives a restart and its overdue phase is advanced then', () => {
    const uid = newUser();
    runEngine.saveSettings(db, uid, defaultSettings());
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'pomodoro' }, now);
    res = runEngine.startRun(db, uid, res.run.version, now);
    const runId = res.run.id;
    const end = res.run.phase_ends_ms;

    // Simulate a restart: drop the connection and open the file again.
    db.close();
    db = new Database(TMP_DB);
    db.pragma('foreign_keys = ON');

    runEngine.advanceRuns(db, end + 10 * MIN);
    const run = runEngine.getActiveRun(db, uid);
    assert(run && run.status === 'waiting' && run.focus_done === 1, 'phase advanced after restart');
    const rows = sessionsFor(runId);
    assert(rows[0].end_ms === end, 'session closed at the original phase end');
    return true;
  });

  await test('group state fields are present and contain no goal/task names', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'Secret Goal Name');
    const tid = insertTask(gid, uid, 'Secret Task Name', 0);
    const res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid, taskId: tid }, NOW);
    const pub = runEngine.publicRunState(db, uid);
    assert(pub, 'public state present');
    for (const k of ['mode', 'run_state', 'session_no', 'sessions_total', 'phase_ends_ms']) {
      assert(k in pub, 'missing field ' + k);
    }
    assert(pub.mode === 'marathon' && pub.run_state === 'marathon', 'marathon state');
    assert(pub.sessions_total === null, 'marathon has no sessions_total');
    const json = JSON.stringify(pub);
    assert(!json.includes('Secret Goal Name') && !json.includes('Secret Task Name'), 'no names leaked');

    // A ready Pomodoro is not shown to the group at all.
    const uid2 = newUser();
    runEngine.createRun(db, uid2, { mode: 'pomodoro' }, NOW);
    assert(runEngine.publicRunState(db, uid2) === null, 'ready pomodoro hidden from the group');
    return true;
  });

  await test('the run view reports focus_ms and tasks finished', () => {
    const uid = newUser();
    const gid = insertGoal(uid, 'View fields');
    insertTask(gid, uid, 'A', 0);
    insertTask(gid, uid, 'B', 1);
    let now = NOW;
    let res = runEngine.createRun(db, uid, { mode: 'marathon', goalId: gid }, now);
    assert(res.run.focus_ms === 0, 'focus_ms starts at 0');
    assert(res.run.tasks_finished === 0, 'tasks_finished starts at 0');
    now += 5 * MIN;
    res = runEngine.taskFinished(db, uid, res.run.version, now);
    assert(res.run.focus_ms === 5 * MIN, 'focus_ms 5m, got ' + res.run.focus_ms);
    assert(res.run.tasks_finished === 1, 'tasks_finished 1, got ' + res.run.tasks_finished);
    return true;
  });

  await test('another user cannot touch the run', () => {
    const a = newUser();
    const b = newUser();
    let res = runEngine.createRun(db, a, { mode: 'marathon' }, NOW);
    const version = res.run.version;
    assert(runEngine.getActiveRun(db, b) === undefined, 'B has no run');
    const attempt = runEngine.pauseRun(db, b, version, NOW + MIN);
    assert(!attempt.ok && attempt.status === 404, 'B pause -> 404');
    // A's run is untouched.
    const aRun = runEngine.getActiveRun(db, a);
    assert(aRun && aRun.status === 'running', 'A still running');
    return true;
  });
}

// ── http / ws half ───────────────────────────────────────────────────────────

function urlPath(p) {
  const u = new URL(p, BASE + '/');
  return u.pathname + u.search;
}

function hostPort() {
  const u = new URL(BASE);
  return { hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80) };
}

function req(method, p, opts = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = hostPort();
    const target = urlPath(p);
    const headers = {};
    let body;
    if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    if (opts.cookie) headers['Cookie'] = opts.cookie;
    if (opts.origin) headers['Origin'] = opts.origin;
    if (opts.referer) headers['Referer'] = opts.referer;

    const reqObj = http.request({ hostname, port, path: target, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json, cookie: res.headers['set-cookie'] || null });
      });
    });
    reqObj.on('error', reject);
    reqObj.setTimeout(15000, () => { reqObj.destroy(); reject(new Error('timeout')); });
    if (body) reqObj.write(body);
    reqObj.end();
  });
}

function parseCookie(arr) {
  if (!arr) return '';
  if (Array.isArray(arr)) {
    for (const c of arr) if (c.startsWith('sessionId=')) return c.split(';')[0];
    return '';
  }
  return arr;
}

function wsUrl() { return BASE.replace(/^http/, 'ws'); }

function openWs(cookie, groupId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl() + '/ws/group/' + groupId, { headers: { Cookie: cookie } });
    ws.seen = [];
    ws.on('message', (d) => ws.seen.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws open timeout')), 5000);
  });
}

function waitForMessage(ws, predicate, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const found = ws.seen.find(predicate);
    if (found) return resolve(found);
    const timer = setTimeout(() => { ws.off('message', handler); reject(new Error('timeout waiting for message')); }, timeout);
    function handler(d) {
      const m = JSON.parse(d.toString());
      if (predicate(m)) { clearTimeout(timer); ws.off('message', handler); resolve(m); }
    }
    ws.on('message', handler);
  });
}

async function httpTests() {
  console.log('\n── HTTP / WebSocket ──────────────────────────────────');

  const nameA = 'r_a_' + RND;
  const nameB = 'r_b_' + RND;
  const pw = 'test1234';

  async function register(name) {
    const r = await req('POST', '/register', { form: { username: name, password: pw, signup_code: SIGNUP_CODE } });
    assert(r.status === 302, 'register ' + name + ' got ' + r.status);
    return parseCookie(r.cookie);
  }

  const cookieA = await register(nameA);
  const cookieB = await register(nameB);
  assert(cookieA && cookieB, 'both users registered');

  // A creates a group and invites B.
  await req('POST', '/create-group', { form: { name: 'runs_' + RND, weekly_quota: '0' }, cookie: cookieA });
  const home = await req('GET', '/groups', { cookie: cookieA });
  const gm = home.body.match(/\/group\/(\d+)/);
  assert(gm, 'group id');
  const groupId = gm[1];
  await req('POST', '/group/' + groupId + '/invite', { form: { username: nameB }, cookie: cookieA });
  const accepted = await req('POST', '/invite/' + groupId + '/accept', { cookie: cookieB });
  assert(accepted.status === 302, 'B accepted the invite');

  // Settings round-trip.
  await test('GET /api/study/settings returns the defaults', async () => {
    const r = await req('GET', '/api/study/settings', { cookie: cookieA });
    assert(r.status === 200, 'status ' + r.status);
    return r.json.settings.focus_min === 25 && r.json.settings.sessions_total === 4 && r.json.ranges.focus_min[1] === 180;
  });

  await test('PUT /api/study/settings validates the ranges', async () => {
    const bad = await req('PUT', '/api/study/settings', { cookie: cookieA, body: { focus_min: 0 } });
    assert(bad.status === 400, 'focus_min 0 rejected, got ' + bad.status);
    const tooBig = await req('PUT', '/api/study/settings', { cookie: cookieA, body: { sessions_total: 99 } });
    assert(tooBig.status === 400, 'sessions_total 99 rejected');
    const good = await req('PUT', '/api/study/settings', { cookie: cookieA, body: { focus_min: 30, short_break_min: 6 } });
    assert(good.status === 200 && good.json.settings.focus_min === 30, 'good settings saved');
    return true;
  });

  await test('GET /api/study/summary returns the counters', async () => {
    const r = await req('GET', '/api/study/summary', { cookie: cookieA });
    assert(r.status === 200, 'status ' + r.status);
    return typeof r.json.today_ms === 'number' && typeof r.json.week_ms === 'number'
      && typeof r.json.pomodoros_week === 'number' && typeof r.json.tasks_done_week === 'number'
      && typeof r.json.goals_finished === 'number';
  });

  // B watches A over the group WebSocket.
  const wsB = await openWs(cookieB, groupId);
  const stateMsg = await waitForMessage(wsB, m => m.type === 'state');
  await test('group state message carries the run fields', async () => {
    assert(Array.isArray(stateMsg.members) && stateMsg.members.length >= 2, 'members list');
    const a = stateMsg.members.find(m => m.username === nameA);
    assert(a, 'found A in members');
    for (const k of ['mode', 'run_state', 'session_no', 'sessions_total', 'phase_ends_ms']) {
      assert(k in a, 'missing field ' + k);
    }
    return true;
  });

  // A creates a goal with a secret name and starts a goal marathon.
  const goalRes = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'Top Secret Goal', tasks: ['Top Secret Task'] } });
  assert(goalRes.status === 201, 'goal created');
  const goalId = goalRes.json.goal.id;
  const goalDetail = await req('GET', '/api/goals/' + goalId, { cookie: cookieA });
  const taskId = goalDetail.json.goal.tasks[0].id;

  await test('A can create a goal marathon and GET /api/study/run shows it', async () => {
    const r = await req('POST', '/api/study/run', {
      cookie: cookieA,
      body: { mode: 'marathon', goal_id: goalId, task_id: taskId },
    });
    assert(r.status === 201, 'status ' + r.status);
    const g = await req('GET', '/api/study/run', { cookie: cookieA });
    return g.json.run && g.json.run.mode === 'marathon' && g.json.run.status === 'running' && g.json.server_now_ms > 0;
  });

  await test('the group update shows A studying with no goal/task names', async () => {
    const update = await waitForMessage(wsB, m => m.type === 'update' && m.member && m.member.username === nameA && m.member.run_state === 'marathon');
    assert(update.member.mode === 'marathon', 'mode marathon');
    assert(update.member.phase_ends_ms === null, 'marathon has no phase end');
    const json = JSON.stringify(update);
    assert(!json.includes('Top Secret Goal') && !json.includes('Top Secret Task'), 'no names in the group message');
    return true;
  });

  await test('a stale version answers 409 over HTTP', async () => {
    const run = (await req('GET', '/api/study/run', { cookie: cookieA })).json.run;
    const first = await req('POST', '/api/study/run/pause', { cookie: cookieA, body: { version: run.version } });
    assert(first.status === 200, 'pause ok');
    const stale = await req('POST', '/api/study/run/pause', { cookie: cookieA, body: { version: run.version } });
    assert(stale.status === 409, 'stale pause 409, got ' + stale.status);
    // Resume so the run is running again.
    const resumed = await req('POST', '/api/study/run/start', { cookie: cookieA, body: { version: first.json.run.version } });
    assert(resumed.status === 200, 'resume ok');
    return true;
  });

  await test('B cannot touch A\'s run', async () => {
    const run = (await req('GET', '/api/study/run', { cookie: cookieA })).json.run;
    const r = await req('POST', '/api/study/run/pause', { cookie: cookieB, body: { version: run.version } });
    assert(r.status === 404, 'B pause A -> 404, got ' + r.status);
    const bRun = await req('GET', '/api/study/run', { cookie: cookieB });
    return bRun.json.run === null;
  });

  await test('quit ends the run and leaves the task unchecked', async () => {
    const run = (await req('GET', '/api/study/run', { cookie: cookieA })).json.run;
    const r = await req('POST', '/api/study/run/quit', { cookie: cookieA, body: { version: run.version } });
    assert(r.status === 200 && r.json.run.end_reason === 'quit', 'quit ok');
    const g = await req('GET', '/api/goals/' + goalId, { cookie: cookieA });
    assert(g.json.goal.tasks[0].done_at_ms == null, 'task still unchecked after quit');
    // GET /api/study/run returns the just-ended run as last_run so the screen
    // can still show its summary.
    const after = await req('GET', '/api/study/run', { cookie: cookieA });
    assert(after.json.run === null, 'no active run after quit');
    assert(after.json.last_run && after.json.last_run.end_reason === 'quit', 'last_run present after quit');
    return true;
  });

  await test('the group page Start/Stop delegate to the engine', async () => {
    const start = await req('POST', '/group/' + groupId + '/start', { cookie: cookieA });
    assert(start.status === 200 && start.json.ok, 'group start ok');
    const running = await req('GET', '/api/study/run', { cookie: cookieA });
    assert(running.json.run && running.json.run.mode === 'marathon' && running.json.run.status === 'running', 'group start created a marathon run');

    const stop = await req('POST', '/group/' + groupId + '/stop', { cookie: cookieA });
    assert(stop.status === 200 && stop.json.ok, 'group stop ok');
    const stopped = await req('GET', '/api/study/run', { cookie: cookieA });
    assert(stopped.json.run === null, 'stop ended the run');
    return true;
  });

  await test('group Start answers run_active when a run is already going', async () => {
    const first = await req('POST', '/group/' + groupId + '/start', { cookie: cookieA });
    assert(first.status === 200, 'first start');
    const second = await req('POST', '/group/' + groupId + '/start', { cookie: cookieA });
    assert(second.status === 409 && second.json.error === 'run_active', 'second start is run_active, got ' + second.status);
    await req('POST', '/group/' + groupId + '/stop', { cookie: cookieA });
    return true;
  });

  await test('outsider cannot reach the run API', async () => {
    const r = await req('GET', '/api/study/run', {});
    return r.status === 401;
  });

  wsB.close();
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`run-engine tests against ${BASE}`);
  console.log(`temp db: ${TMP_DB}`);
  console.log(`suffix: ${RND}\n`);

  await engineTests();
  try {
    await httpTests();
  } catch (err) {
    console.log('\n  FAIL HTTP setup:', err.message);
    failed++;
  }

  db.close();
  try { fs.unlinkSync(TMP_DB); } catch {}

  console.log('\n── Results ────────────────────────────────────────────');
  console.log(`  ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  try { fs.unlinkSync(TMP_DB); } catch {}
  process.exit(1);
});
