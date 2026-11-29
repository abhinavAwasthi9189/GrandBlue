// Study tab pages (server-rendered EJS).
//
// Step 2 of the Study tab: the home (goals list) and the goal page. Timers,
// runs and the summary API come in later steps. The JSON API for goals/tasks
// lives in server/goals.js; this file only renders pages.

const { getGoal, getTasks, listGoals, statusCounts } = require('./goalData');
const studyState = require('./studyState');

const STATUSES = ['all', 'to_start', 'ongoing', 'finished', 'archived'];

function pendingInviteCount(db, userId) {
  return db.prepare(
    "SELECT COUNT(*) AS cnt FROM memberships WHERE user_id = ? AND status = 'invited'"
  ).get(userId).cnt;
}

module.exports = async function (fastify, opts) {
  const db = fastify.db;

  // Study home — the landing tab.
  fastify.get('/study', async (req, reply) => {
    if (!req.session.userId) return reply.redirect('/login');

    const userId = req.session.userId;
    const status = STATUSES.includes(req.query.status) ? req.query.status : 'all';
    const now = Date.now();

    const goals = listGoals(db, userId, status, now);
    const counts = statusCounts(db, userId, now);

    // Totals strip: today and this week, both from the sessions table.
    const todayMs = studyState.weekTotalForUser(db, userId, studyState.getDayStartIST(now), now);
    const weekMs = studyState.weekTotalForUser(db, userId, studyState.getWeekStartIST(now), now);

    return reply.view('study-home', {
      session: req.session,
      goals,
      counts,
      status,
      todayMs,
      weekMs,
      pendingInviteCount: pendingInviteCount(db, userId),
    });
  });

  // Goal page — checklist, selection and the sticky start bar.
  fastify.get('/study/goal/:id', async (req, reply) => {
    if (!req.session.userId) return reply.redirect('/login');

    const userId = req.session.userId;
    const id = Number(req.params.id);
    const now = Date.now();

    const goal = (Number.isInteger(id) && id > 0) ? getGoal(db, userId, id, now) : null;
    if (!goal) return reply.callNotFound();

    goal.tasks = getTasks(db, id, now);

    return reply.view('study-goal', {
      session: req.session,
      goal,
      pendingInviteCount: pendingInviteCount(db, userId),
    });
  });
};
