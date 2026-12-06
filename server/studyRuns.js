'use strict';

// Study step 3: the run API, the settings and summary APIs, and the background
// job. All the time logic is in server/runEngine.js; the handlers here are thin
// wrappers that validate input, call the engine, map the result to a status
// code and broadcast the change.
//
// Routes:
//   GET/PUT /api/study/settings
//   GET     /api/study/summary
//   GET     /api/study/run
//   POST    /api/study/run            create (pomodoro or marathon)
//   POST    /api/study/run/start      begin / resume / next phase
//   POST    /api/study/run/pause
//   POST    /api/study/run/task-finished
//   POST    /api/study/run/skip-task
//   POST    /api/study/run/switch-task
//   POST    /api/study/run/undo
//   POST    /api/study/run/quit
//
// Every action takes the `version` it saw and answers 409 when it is stale, so
// a double tap cannot do a thing twice.

const rateLimit = require('./rateLimit');
const runEngine = require('./runEngine');
const live = require('./live');
const { getWeekStartIST, getDayStartIST, WEEK_MS, weekTotalForUser } = require('./studyState');

// Writes are rate-limited per user. Starting/resuming is tighter than the rest.
const runWriteRL = rateLimit({ max: 120, windowMs: 60000, json: true, keyFn: req => 'run:' + req.session.userId });
const runStartRL = rateLimit({ max: 30, windowMs: 60000, json: true, keyFn: req => 'runstart:' + req.session.userId });

function requireUser(req, reply) {
  if (!req.session.userId) {
    reply.code(401).send({ ok: false, error: 'login required' });
    return false;
  }
  return true;
}

function readVersion(body) {
  if (!body || body.version === undefined || body.version === null) return null;
  const n = Number(body.version);
  return Number.isInteger(n) ? n : null;
}

module.exports = async function (fastify, opts) {
  const db = fastify.db;

  // Register the push notification function so the run engine can send phase-end
  // notifications. The sendPush decorator is added by server/push.js.
  runEngine.setSendPush(typeof fastify.sendPush === 'function' ? fastify.sendPush : null);

  // Tell the user's group WebSockets and the user's own WebSockets that the run
  // changed.
  function afterChange(userId) {
    live.broadcastUser(db, userId);
    live.broadcastUserRun(db, userId);
  }

  function finish(reply, userId, res) {
    if (res.ok) {
      afterChange(userId);
      const body = { ok: true, run: res.run };
      if (res.ended) body.ended = res.ended;
      if (res.only_task) body.only_task = true;
      if (res.undone_task !== undefined) body.undone_task = res.undone_task;
      return reply.send(body);
    }
    return reply.code(res.status || 400).send({ ok: false, error: res.error, run: res.run || null });
  }

  // Wrap an action so it reads the version, calls the engine and answers 409.
  function action(engineFn, rl) {
    return async (req, reply) => {
      if (!requireUser(req, reply)) return;
      { const r = (rl || runWriteRL)(req, reply); if (r !== true) return r; }
      const version = readVersion(req.body);
      if (version === null) return reply.code(400).send({ ok: false, error: 'version required' });
      const res = engineFn(req.session.userId, version, req.body || {}, Date.now());
      return finish(reply, req.session.userId, res);
    };
  }

  // ── settings ──────────────────────────────────────────────────────────────

  fastify.get('/api/study/settings', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return reply.send({
      ok: true,
      settings: runEngine.getSettings(db, req.session.userId),
      defaults: runEngine.DEFAULTS,
      ranges: runEngine.RANGES,
    });
  });

  fastify.put('/api/study/settings', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = runWriteRL(req, reply); if (r !== true) return r; }

    const current = runEngine.getSettings(db, req.session.userId);
    const checked = runEngine.validateSettings(req.body || {}, current);
    if (checked.error) return reply.code(400).send({ ok: false, error: checked.error });

    const settings = runEngine.saveSettings(db, req.session.userId, checked.settings);
    return reply.send({ ok: true, settings });
  });

  // ── summary ───────────────────────────────────────────────────────────────

  fastify.get('/api/study/summary', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const userId = req.session.userId;
    const now = Date.now();
    const weekStart = getWeekStartIST(now);
    const weekEnd = weekStart + WEEK_MS;

    const today_ms = weekTotalForUser(db, userId, getDayStartIST(now), now);
    const week_ms = weekTotalForUser(db, userId, weekStart, now);

    const pomodoros_week = db.prepare(`
      SELECT COUNT(*) AS c FROM sessions
      WHERE user_id = ? AND kind = 'focus' AND completed = 1 AND start_ms >= ? AND start_ms < ?
    `).get(userId, weekStart, weekEnd).c;

    const tasks_done_week = db.prepare(`
      SELECT COUNT(*) AS c FROM tasks
      WHERE user_id = ? AND done_at_ms IS NOT NULL AND done_at_ms >= ? AND done_at_ms < ?
    `).get(userId, weekStart, weekEnd).c;

    const goals_finished = db.prepare(`
      SELECT COUNT(*) AS c FROM goals g
      WHERE g.user_id = ? AND g.archived_at IS NULL
        AND (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) > 0
        AND (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NULL) = 0
    `).get(userId).c;

    return reply.send({ ok: true, today_ms, week_ms, pomodoros_week, tasks_done_week, goals_finished, server_now_ms: now });
  });

  // ── run ───────────────────────────────────────────────────────────────────

  fastify.get('/api/study/run', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const now = Date.now();
    const userId = req.session.userId;
    const run = runEngine.getActiveRun(db, userId);
    // When there is no active run, also hand back the run that just ended (if
    // any), so the screen can show its summary after a background ending.
    const lastRun = run ? null : runEngine.getRecentlyEndedRun(db, userId, now - 10 * 60 * 1000);
    return reply.send({
      ok: true,
      run: runEngine.runView(db, run, now),
      last_run: runEngine.runView(db, lastRun, now),
      server_now_ms: now,
    });
  });

  // Create: pomodoro or marathon, with a goal + unchecked task, or neither.
  fastify.post('/api/study/run', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = runWriteRL(req, reply); if (r !== true) return r; }

    const body = req.body || {};
    const res = runEngine.createRun(db, req.session.userId, {
      mode: body.mode,
      goalId: body.goal_id,
      taskId: body.task_id,
    }, Date.now());
    if (!res.ok) {
      return reply.code(res.status || 400).send({ ok: false, error: res.error, run: res.run || null });
    }
    afterChange(req.session.userId);
    return reply.code(201).send({ ok: true, run: res.run });
  });

  fastify.post('/api/study/run/start', action(
    (userId, version, body, now) => runEngine.startRun(db, userId, version, now),
    runStartRL,
  ));

  fastify.post('/api/study/run/pause', action(
    (userId, version, body, now) => runEngine.pauseRun(db, userId, version, now),
  ));

  fastify.post('/api/study/run/task-finished', action(
    (userId, version, body, now) => runEngine.taskFinished(db, userId, version, now),
  ));

  fastify.post('/api/study/run/skip-task', action(
    (userId, version, body, now) => runEngine.skipTask(db, userId, version, now),
  ));

  fastify.post('/api/study/run/switch-task', action(
    (userId, version, body, now) => runEngine.switchTask(db, userId, body.task_id, version, now),
  ));

  fastify.post('/api/study/run/undo', action(
    (userId, version, body, now) => runEngine.undo(db, userId, version, now),
  ));

  fastify.post('/api/study/run/quit', action(
    (userId, version, body, now) => runEngine.quitRun(db, userId, version, now),
  ));

  // ── background job ────────────────────────────────────────────────────────

  // Advance overdue phases (also catches up after a restart) and end idle runs.
  function tick() {
    const changed = runEngine.advanceRuns(db, Date.now());
    for (const userId of changed) afterChange(userId);
  }

  // First tick at startup: phases that ended while the server was down are
  // advanced now, with their sessions closed at the original end time.
  tick();
  setInterval(tick, 1000);
};
