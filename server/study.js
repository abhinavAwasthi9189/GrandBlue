const { WebSocketServer } = require('ws');
const { getWeekStartIST, WEEK_MS, getMemberState, isActiveMember, getActiveMembers } = require('./studyState');
const { GROUP_COLORS } = require('./colors');
const runEngine = require('./runEngine');
const live = require('./live');

const MAX_SESSION_MS = (parseFloat(process.env.MAX_SESSION_HOURS) || 6) * 3600000;
const CLEANUP_INTERVAL = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

module.exports = async function (fastify, opts) {
  const db = fastify.db;
  const wss = new WebSocketServer({ noServer: true });
  const userConnCount = new Map();
  const userDisconnectedAt = new Map();

  function parseCookies(header) {
    const out = {};
    for (const part of (header || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
    }
    return out;
  }

  function decodeSessionId(value) {
    const prefix = '@fastify/session:v1.';
    if (value.startsWith(prefix)) {
      try {
        const decoded = JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString());
        if (Array.isArray(decoded) && decoded.length === 2 && typeof decoded[0] === 'string') {
          return decoded[0];
        }
      } catch {}
    }
    return value;
  }

  function statePayload(db) {
    const nowMs = Date.now();
    return { server_now_ms: nowMs };
  }

  fastify.server.on('upgrade', (req, socket, head) => {
    const m = req.url.match(/^\/ws\/group\/(\d+)$/);
    if (!m) return;
    const groupId = Number(m[1]);
    const isSecure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    req.url = (isSecure ? 'wss://' : 'ws://') + req.headers.host + req.url;
    const sessionCookie = parseCookies(req.headers.cookie).sessionId;
    if (!sessionCookie) { socket.destroy(); return; }
    const unsigned = opts.cookieSigner.unsign(sessionCookie);
    if (!unsigned.valid) { socket.destroy(); return; }
    const storeId = decodeSessionId(unsigned.value);
    opts.sessionStore.get(storeId, (err, session) => {
      if (err || !session || !session.userId) { socket.destroy(); return; }
      if (!isActiveMember(db, groupId, session.userId)) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.userId = session.userId;
        ws.groupId = groupId;
        live.addConnection(ws);
        userConnCount.set(session.userId, (userConnCount.get(session.userId) || 0) + 1);
        userDisconnectedAt.delete(session.userId);
        ws.send(JSON.stringify(Object.assign({
          type: 'state',
          members: getActiveMembers(db, groupId).map(a => ({
            ...getMemberState(db, a.id),
            color: a.color,
          })),
        }, statePayload(db))));
        ws.on('close', () => {
          live.removeConnection(ws);
          const cnt = userConnCount.get(ws.userId) || 0;
          if (cnt <= 1) {
            userConnCount.delete(ws.userId);
            if (db.prepare('SELECT 1 FROM sessions WHERE user_id = ? AND end_ms IS NULL').get(ws.userId)) {
              userDisconnectedAt.set(ws.userId, Date.now());
            }
          } else {
            userConnCount.set(ws.userId, cnt - 1);
          }
        });
      });
    });
  });

  // The fan-out itself lives in server/live.js so sibling plugins can reach it.
  fastify.decorate('broadcastToGroup', (groupId, message) => live.broadcast(groupId, message));

  // The group page's Start/Stop are the same engine as the Study tab: Start is
  // a quick marathon, Stop behaves like Quit. The URLs and responses are kept.
  fastify.post('/group/:id/start', async (req, reply) => {
    const groupId = Number(req.params.id);
    if (!isActiveMember(db, groupId, req.session.userId)) {
      return reply.code(403).send({ ok: false });
    }
    const now = Date.now();
    const res = runEngine.createRun(db, req.session.userId, { mode: 'marathon' }, now);
    if (!res.ok) {
      // A run is already active: the UI can ask "End the current one?".
      return reply.code(res.status || 400).send({
        ok: false,
        error: res.error === 'run_active' ? 'run_active' : res.error,
        run: res.run || null,
      });
    }
    live.broadcastUser(db, req.session.userId);
    live.broadcastUserRun(db, req.session.userId);
    return reply.send({ ok: true, startMs: now, run: res.run });
  });

  fastify.post('/group/:id/stop', async (req, reply) => {
    const groupId = Number(req.params.id);
    if (!isActiveMember(db, groupId, req.session.userId)) {
      return reply.code(403).send({ ok: false });
    }
    const run = runEngine.getActiveRun(db, req.session.userId);
    if (!run) return reply.code(400).send({ ok: false, error: 'not studying' });

    const now = Date.now();
    let endMs = req.body && req.body.endMs ? parseInt(req.body.endMs, 10) : now;
    if (isNaN(endMs) || endMs > now) endMs = now;
    // Keep the old guard: an end time before the current stretch's start + 1
    // minute is ignored and "now" is used instead.
    const open = db.prepare(
      'SELECT start_ms FROM sessions WHERE user_id = ? AND end_ms IS NULL'
    ).get(req.session.userId);
    const minEndMs = (open ? open.start_ms : now) + 60000;
    if (endMs < minEndMs) endMs = now;

    const res = runEngine.quitRun(db, req.session.userId, null, now, { endMs });
    live.broadcastUser(db, req.session.userId);
    live.broadcastUserRun(db, req.session.userId);
    return reply.send({ ok: true, run: res.run });
  });

  fastify.post('/group/:id/heartbeat', async (req, reply) => {
    const groupId = Number(req.params.id);
    if (!isActiveMember(db, groupId, req.session.userId)) {
      return reply.code(403).send({ ok: false });
    }
    const info = db.prepare(
      'UPDATE sessions SET last_heartbeat_ms = ? WHERE user_id = ? AND end_ms IS NULL'
    ).run(Date.now(), req.session.userId);
    return reply.send({ ok: info.changes > 0 });
  });

  fastify.get('/api/session/current', async (req, reply) => {
    if (!req.session.userId) return reply.send({ session: null, server_now_ms: Date.now() });
    const row = db.prepare(
      'SELECT start_ms, last_heartbeat_ms FROM sessions WHERE user_id = ? AND end_ms IS NULL'
    ).get(req.session.userId);
    return reply.send({ session: row || null, server_now_ms: Date.now() });
  });

  function getISTOffset(ms) {
    return ms + 5.5 * 60 * 60 * 1000;
  }

  function dailyTotalsForGroup(db, groupId, weekStart) {
    const members = db.prepare(`
      SELECT u.id, u.username, u.avatar, m.color_index
      FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? AND m.status = 'active'
      ORDER BY u.username
    `).all(groupId).map(m => ({
      ...m,
      color: GROUP_COLORS[m.color_index] || GROUP_COLORS[0],
    }));

    const now = Date.now();
    const days = [];

    for (let d = 0; d < 7; d++) {
      const dayStart = weekStart + d * DAY_MS;
      const dayEnd = dayStart + DAY_MS;
      const dayLabel = new Date(getISTOffset(dayStart)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });

      const dayData = members.map(m => {
        const row = db.prepare(`
          SELECT COALESCE(SUM(
            MAX(0, MIN(COALESCE(s.end_ms, ?), ?) - MAX(s.start_ms, ?))
          ), 0) AS total_ms
          FROM sessions s
          WHERE s.user_id = ?
            AND s.start_ms < ?
            AND (s.end_ms IS NULL OR s.end_ms > ?)
        `).get(now, dayEnd, dayStart, m.id, dayEnd, dayStart);
        return { userId: m.id, username: m.username, minutes: Math.round(row.total_ms / 60000) };
      });

      days.push({ label: dayLabel, data: dayData });
    }
    return { days, members: members.map(m => ({ userId: m.id, username: m.username, hasAvatar: !!m.avatar, color: m.color })) };
  }

  fastify.get('/api/group/:id/study/daily', async (req, reply) => {
    const groupId = Number(req.params.id);
    const group = db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
    if (!group) return reply.code(404).send({ ok: false });

    if (!isActiveMember(db, groupId, req.session.userId)) {
      return reply.code(403).send({ ok: false, error: 'not a member' });
    }

    const raw = req.query.week;
    let weekStart;
    if (raw) {
      const parsed = new Date(raw + 'T00:00:00+05:30');
      if (isNaN(parsed.getTime())) return reply.code(400).send({ ok: false, error: 'invalid week' });
      weekStart = parsed.getTime();
    } else {
      weekStart = getWeekStartIST();
    }

    const result = dailyTotalsForGroup(db, groupId, weekStart);
    return reply.send({ ok: true, weekStart, days: result.days, members: result.members });
  });

  setInterval(() => {
    const now = Date.now();
    for (const [userId, disconnectedAt] of userDisconnectedAt) {
      if (now - disconnectedAt >= MAX_SESSION_MS) {
        const endMs = now - MAX_SESSION_MS;
        const info = db.prepare(
          'UPDATE sessions SET end_ms = ? WHERE user_id = ? AND end_ms IS NULL'
        ).run(endMs, userId);
        if (info.changes > 0) {
          // A marathon has no phase end, so also end its run at the same time.
          runEngine.endForMaxSession(db, userId, endMs);
          live.broadcastUser(db, userId);
          live.broadcastUserRun(db, userId);
          fastify.log.info('closed session for user %d (disconnected > MAX_SESSION_HOURS)', userId);
        }
        userDisconnectedAt.delete(userId);
      }
    }
  }, CLEANUP_INTERVAL);
};