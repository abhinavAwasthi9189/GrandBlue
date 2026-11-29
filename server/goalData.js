// Shared goal/task SQL for the Study tab.
//
// Used by the JSON API (server/goals.js) and the Study pages
// (server/studyPages.js) so the derivation rules live in one place.
//
// Goal status is derived from its tasks and never stored:
//   to_start = no task done (also when the goal has no tasks)
//   ongoing  = some done, not all
//   finished = at least one task and all done
//
// focus_ms is the clamped sum of a goal's / task's session rows. Open sessions
// (end_ms NULL) count up to now. Pomodoro focus and marathon time are the same
// kind of study time.

const STATUS_CASE = `CASE
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id) = 0 THEN 'to_start'
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NULL) = 0 THEN 'finished'
  WHEN (SELECT COUNT(*) FROM tasks t WHERE t.goal_id = g.id AND t.done_at_ms IS NOT NULL) = 0 THEN 'to_start'
  ELSE 'ongoing'
END`;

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

// One goal by id, scoped to its owner. Returns undefined when it does not
// exist or belongs to someone else (never leak another user's goal).
function getGoal(db, userId, id, nowMs = Date.now()) {
  return db.prepare(
    `SELECT ${GOAL_COLUMNS} FROM goals g WHERE g.id = @id AND g.user_id = @uid`
  ).get({ id, uid: userId, now: nowMs });
}

// A goal's tasks in list order.
function getTasks(db, goalId, nowMs = Date.now()) {
  return db.prepare(
    `SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.goal_id = @id ORDER BY t.position, t.id`
  ).all({ id: goalId, now: nowMs });
}

// Goals for one user, filtered by status. "all" means not archived, with
// finished goals last. "archived" is its own filter.
function listGoals(db, userId, status, nowMs = Date.now()) {
  const params = { uid: userId, now: nowMs };
  const archived = status === 'archived' ? 'IS NOT NULL' : 'IS NULL';
  let sql = `SELECT * FROM (SELECT ${GOAL_COLUMNS} FROM goals g
    WHERE g.user_id = @uid AND g.archived_at ${archived})`;

  if (status === 'all') {
    sql += ` ORDER BY (status = 'finished'), created_at DESC`;
  } else if (status === 'archived') {
    sql += ` ORDER BY archived_at DESC`;
  } else {
    sql += ` WHERE status = @status ORDER BY created_at DESC`;
    params.status = status;
  }
  return db.prepare(sql).all(params);
}

// Counts for the filter chips: all (non-archived) plus each status, plus
// archived on its own.
function statusCounts(db, userId, nowMs = Date.now()) {
  const rows = db.prepare(`SELECT status, COUNT(*) AS c FROM (
    SELECT ${STATUS_CASE} AS status FROM goals g
    WHERE g.user_id = @uid AND g.archived_at IS NULL
  ) GROUP BY status`).all({ uid: userId, now: nowMs });

  const archived = db.prepare(
    'SELECT COUNT(*) AS c FROM goals WHERE user_id = ? AND archived_at IS NOT NULL'
  ).get(userId).c;

  const counts = { all: 0, to_start: 0, ongoing: 0, finished: 0, archived };
  for (const r of rows) {
    counts[r.status] = r.c;
    counts.all += r.c;
  }
  return counts;
}

module.exports = { GOAL_COLUMNS, TASK_COLUMNS, getGoal, getTasks, listGoals, statusCounts };
