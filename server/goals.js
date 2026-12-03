const rateLimit = require('./rateLimit');
const { GOAL_COLUMNS, TASK_COLUMNS, getGoal } = require('./goalData');
const runEngine = require('./runEngine');
const live = require('./live');

// Limits from the study spec (enforced here, never only in the UI).
const MAX_ACTIVE_GOALS = 50;
const MAX_TASKS_PER_GOAL = 100;
const MAX_GOAL_TITLE = 80;
const MAX_TASK_TITLE = 200;

// Write limits, keyed per user (a fresh account gets a fresh bucket, so the
// test suite and normal use never trip them).
const goalWriteRL = rateLimit({ max: 120, windowMs: 60000, json: true, keyFn: req => 'goal:' + req.session.userId });
const taskWriteRL = rateLimit({ max: 300, windowMs: 60000, json: true, keyFn: req => 'task:' + req.session.userId });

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

  // A run can be affected when its goal's tasks or the goal itself change
  // (a task ticked/deleted, or the goal archived/deleted). Tell the user's
  // group and own WebSockets.
  function afterRunChange(userId) {
    live.broadcastUser(db, userId);
    live.broadcastUserRun(db, userId);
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

    return reply.code(201).send({ ok: true, goal: getGoal(db, userId, goalId) });
  });

  fastify.get('/api/goals/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;

    const id = toId(req.params.id);
    if (!id) return reply.code(404).send({ ok: false, error: 'not found' });

    const goal = getGoal(db, req.session.userId, id);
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
        const now = Date.now();
        db.prepare('UPDATE goals SET archived_at = ? WHERE id = ?').run(now, id);
        // Archiving a goal with an active run ends the run.
        if (runEngine.onGoalRemoved(db, userId, id, now)) afterRunChange(userId);
      } else if (!archived && goal.archived_at) {
        db.prepare('UPDATE goals SET archived_at = NULL WHERE id = ?').run(id);
      }
    }

    return reply.send({ ok: true, goal: getGoal(db, userId, id) });
  });

  fastify.delete('/api/goals/:id', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    { const r = goalWriteRL(req, reply); if (r !== true) return r; }

    const id = toId(req.params.id);
    // Deleting a goal with an active run ends the run first (the goal's tasks
    // cascade, and the run's goal_id would become NULL).
    if (id && runEngine.onGoalRemoved(db, req.session.userId, id, Date.now())) {
      afterRunChange(req.session.userId);
    }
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
      // Ticking the current task during a run moves the run to the next one
      // (or ends it with goal_done when none is left).
      if (runEngine.reconcileRun(db, userId, Date.now())) afterRunChange(userId);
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

    // Deleting the current task during a run moves the run to the next one.
    if (runEngine.reconcileRun(db, req.session.userId, Date.now())) afterRunChange(req.session.userId);

    return reply.send({ ok: true });
  });
};
