const rateLimit = require('./rateLimit');

// Limits from the study spec (enforced here, never only in the UI).
const MAX_ACTIVE_GOALS = 50;
const MAX_TASKS_PER_GOAL = 100;
const MAX_GOAL_TITLE = 80;
const MAX_TASK_TITLE = 200;

// Write limits, keyed per user (a fresh account gets a fresh bucket, so the
// test suite and normal use never trip them).
const goalWriteRL = rateLimit({ max: 120, windowMs: 60000, json: true, keyFn: req => 'goal:' + req.session.userId });
const taskWriteRL = rateLimit({ max: 300, windowMs: 60000, json: true, keyFn: req => 'task:' + req.session.userId });

// Goal status is derived from its tasks and never stored:
//   to_start  = no task done (also when there are no tasks)
//   ongoing   = some done, not all
//   finished  = at least one task and all done
const STATUS_CASE = `CASE
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) = 0 THEN 'to_start'
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NULL) = 0 THEN 'finished'
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NOT NULL) = 0 THEN 'to_start'
  ELSE 'ongoing'
END`;

// Focus time = the sum of that goal's / task's session rows. Open sessions
// (end_ms NULL) count up to now, and the clamp keeps any bad row at >= 0.
const FOCUS_GOAL = `(SELECT COALESCE(SUM(MAX(0, MIN(COALESCE(s.end_ms, @now), @now) - s.start_ms)), 0)
  FROM sessions s WHERE s.goal_id = g.id)`;
const FOCUS_TASK = `(SELECT COALESCE(SUM(MAX(0, MIN(COALESCE(s.end_ms, @now), @now) - s.start_ms)), 0)
  FROM sessions s WHERE s.task_id = t.id)`;

const GOAL_COLUMNS = `
  g.id, g.user_id, g.title, g.created_at, g.archived_at,
  (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) AS task_count,
  (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NOT NULL) AS done_count,
  ${FOCUS_GOAL} AS focus_ms,
  ${STATUS_CASE} AS status`;

const TASK_COLUMNS = `
  t.id, t.goal_id, t.title, t.position, t.done_at_ms, t.created_at,
  ${FOCUS_TASK} AS focus_ms`;

function toId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanTitle(value, max) {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (t.length === 0 || t.length > max) return null;
  return t;
}

module.exports = async function (fastify, opts) {
  const db = fastify.db;

  function requireUser(req, reply) {
    if (!req.session.userId) {
      reply.code(401).send({ ok: false, error: 'login required' });
      return false;
    }
    return true;
  }

  function getGoal(userId, id) {
    return db.prepare(
      `SELECT ${GOAL_COLUMNS} FROM goals g WHERE g.id = @id AND g.user_id = @uid`
    ).get({ id, uid: userId, now: Date.now() });
  }

  // ── Goals ──────────────────────────────────────────────────────────────────

  fastify.get('/api/goals', async (req, reply) => {
    if (!requireUser(req, reply)) return;

    const status = String(req.query.status || 'all');
    if (!['all', 'to_start', 'ongoing', 'finished', 'archived'].includes(status)) {
      return reply.code(400).send({ ok: false, error: 'invalid status' });
    }

    const params = { uid: req.session.userId, now: Date.now() };
    const archived = status === 'archived' ? 'IS NOT NULL' : 'IS NULL';
    let sql = `SELECT * FROM (SELECT ${GOAL_COLUMNS} FROM goals g
      WHERE g.user_id = @uid AND g.archived_at ${archived})`;

    if (status === 'all') {
      // Finished goals sit at the bottom of "All".
      sql += ` ORDER BY (status = 'finished'), created_at DESC`;
    } else if (status === 'archived') {
      sql += ` ORDER BY archived_at DESC`;
    } else {
      sql += ` WHERE status = @status ORDER BY created_at DESC`;
      params.status = status;
    }

    return reply.send({ ok: true, goals: db.prepare(sql).all(params) });
  });

  fastify.post('/api/goals', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = goalWriteRL(req, reply); if (r !== true) return r; }

    const body = req.body || {};
    const title = cleanTitle(body.title, MAX_GOAL_TITLE);
    if (!title) return reply.code(400).send({ ok: false, error: 'title required (1-80 characters)' });

    const userId = req.session.userId;
    const active = db.prepare(
      'SELECT COUNT(*) AS c FROM goals WHERE user_id = ? AND archived_at IS NULL'
    ).get(userId).c;
    if (active >= MAX_ACTIVE_GOALS) {
      return reply.code(400).send({ ok: false, error: 'too many active goals (max 50)' });
    }

    // The "New goal" sheet adds a list of tasks in one go.
    const taskTitles = [];
    if (body.tasks !== undefined) {
      if (!Array.isArray(body.tasks) || body.tasks.length > MAX_TASKS_PER_GOAL) {
        return reply.code(400).send({ ok: false, error: 'tasks must be an array of at most 100' });
      }
      for (const raw of body.tasks) {
        const t = cleanTitle(raw, MAX_TASK_TITLE);
        if (!t) return reply.code(400).send({ ok: false, error: 'task titles must be 1-200 characters' });
        taskTitles.push(t);
      }
    }

    const now = Date.now();
    const goalId = db.transaction(() => {
      const info = db.prepare(
        'INSERT INTO goals (user_id, title, created_at) VALUES (?, ?, ?)'
      ).run(userId, title, now);
      taskTitles.forEach((t, i) => {
        db.prepare(
          'INSERT INTO tasks (goal_id, user_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(info.lastInsertRowid, userId, t, i, now);
      });
      return info.lastInsertRowid;
    })();

    return reply.code(201).send({ ok: true, goal: getGoal(userId, goalId) });
  });

  fastify.get('/api/goals/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;

    const id = toId(req.params.id);
    if (!id) return reply.code(404).send({ ok: false, error: 'not found' });

    const goal = getGoal(req.session.userId, id);
    if (!goal) return reply.code(404).send({ ok: false, error: 'not found' });

    goal.tasks = db.prepare(
      `SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.goal_id = @id ORDER BY t.position, t.id`
    ).all({ id, now: Date.now() });

    return reply.send({ ok: true, goal });
  });

  fastify.patch('/api/goals/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = goalWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    const userId = req.session.userId;
    const goal = id && db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(id, userId);
    if (!goal) return reply.code(404).send({ ok: false, error: 'not found' });

    const body = req.body || {};
    if (body.title !== undefined) {
      const title = cleanTitle(body.title, MAX_GOAL_TITLE);
      if (!title) return reply.code(400).send({ ok: false, error: 'title required (1-80 characters)' });
      db.prepare('UPDATE goals SET title = ? WHERE id = ?').run(title, id);
    }
    if (body.archived !== undefined) {
      const archived = !!body.archived;
      if (archived && !goal.archived_at) {
        db.prepare('UPDATE goals SET archived_at = ? WHERE id = ?').run(Date.now(), id);
      } else if (!archived && goal.archived_at) {
        db.prepare('UPDATE goals SET archived_at = NULL WHERE id = ?').run(id);
      }
    }

    return reply.send({ ok: true, goal: getGoal(userId, id) });
  });

  fastify.delete('/api/goals/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = goalWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    const info = id
      ? db.prepare('DELETE FROM goals WHERE id = ? AND user_id = ?').run(id, req.session.userId)
      : { changes: 0 };
    if (info.changes === 0) return reply.code(404).send({ ok: false, error: 'not found' });

    return reply.send({ ok: true });
  });

  // ── Tasks ──────────────────────────────────────────────────────────────────

  fastify.post('/api/goals/:id/tasks', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = taskWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    const userId = req.session.userId;
    const goal = id && db.prepare('SELECT id FROM goals WHERE id = ? AND user_id = ?').get(id, userId);
    if (!goal) return reply.code(404).send({ ok: false, error: 'not found' });

    const title = cleanTitle((req.body || {}).title, MAX_TASK_TITLE);
    if (!title) return reply.code(400).send({ ok: false, error: 'title required (1-200 characters)' });

    const count = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE goal_id = ?').get(id).c;
    if (count >= MAX_TASKS_PER_GOAL) {
      return reply.code(400).send({ ok: false, error: 'too many tasks (max 100)' });
    }

    const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE goal_id = ?').get(id).p;
    const now = Date.now();
    const info = db.prepare(
      'INSERT INTO tasks (goal_id, user_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, userId, title, pos, now);

    const task = db.prepare(
      `SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.id = @id`
    ).get({ id: info.lastInsertRowid, now });

    return reply.code(201).send({ ok: true, task });
  });

  fastify.patch('/api/tasks/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = taskWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    const userId = req.session.userId;
    const task = id && db.prepare(
      'SELECT t.* FROM tasks t JOIN goals g ON g.id = t.goal_id WHERE t.id = ? AND g.user_id = ?'
    ).get(id, userId);
    if (!task) return reply.code(404).send({ ok: false, error: 'not found' });

    const body = req.body || {};
    if (body.title !== undefined) {
      const title = cleanTitle(body.title, MAX_TASK_TITLE);
      if (!title) return reply.code(400).send({ ok: false, error: 'title required (1-200 characters)' });
      db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(title, id);
    }
    if (body.done !== undefined) {
      db.prepare('UPDATE tasks SET done_at_ms = ? WHERE id = ?')
        .run(body.done ? Date.now() : null, id);
    }
    if (body.move !== undefined) {
      if (body.move !== 'up' && body.move !== 'down') {
        return reply.code(400).send({ ok: false, error: "move must be 'up' or 'down'" });
      }
      // Swap positions with the adjacent task in the same goal.
      const neighbor = body.move === 'up'
        ? db.prepare('SELECT id, position FROM tasks WHERE goal_id = ? AND position < ? ORDER BY position DESC LIMIT 1').get(task.goal_id, task.position)
        : db.prepare('SELECT id, position FROM tasks WHERE goal_id = ? AND position > ? ORDER BY position ASC LIMIT 1').get(task.goal_id, task.position);
      if (neighbor) {
        db.transaction(() => {
          db.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(neighbor.position, id);
          db.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(task.position, neighbor.id);
        })();
      }
    }

    const updated = db.prepare(
      `SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.id = @id`
    ).get({ id, now: Date.now() });

    return reply.send({ ok: true, task: updated });
  });

  fastify.delete('/api/tasks/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = taskWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    const info = id
      ? db.prepare(
        'DELETE FROM tasks WHERE id = ? AND goal_id IN (SELECT id FROM goals WHERE user_id = ?)'
      ).run(id, req.session.userId)
      : { changes: 0 };
    if (info.changes === 0) return reply.code(404).send({ ok: false, error: 'not found' });

    return reply.send({ ok: true });
  });
};
