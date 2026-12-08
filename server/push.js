const webpush = require('web-push');
const crypto = require('crypto');
const { isActiveMember } = require('./studyState');
const rateLimit = require('./rateLimit');
const live = require('./live');

const testPushRL = rateLimit({ max: 5, windowMs: 60_000 });

// In-memory store for delayed test results.
// Token -> { status: 'pending'|'done'|'error', userId, sendAt, results?, error? }
const pendingTests = new Map();

// Clean up stale entries every 60 s.
setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of pendingTests) {
    if (entry.status !== 'pending' && now - entry.sentAt > 120_000) {
      pendingTests.delete(token);
    }
  }
}, 60_000);

const ALLOWED_PUSH_HOSTS = [
  'fcm.googleapis.com',
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
];

function isAllowedPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') return false;
    return ALLOWED_PUSH_HOSTS.some(h =>
      h.startsWith('.') ? url.hostname.endsWith(h) : url.hostname === h
    );
  } catch { return false; }
}

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || null;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || null;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:abs@example.com';

const VAPID_CFG = VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY;
if (VAPID_CFG) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const VAPID_SUBJECT_VALID = VAPID_SUBJECT.startsWith('mailto:') || VAPID_SUBJECT.startsWith('https://');

const COOLDOWN_MS = 10 * 60 * 1000;

function requireAuth(req, reply) {
  if (!req.session.userId) {
    reply.code(401).send({ ok: false });
    return false;
  }
  return true;
}

// The single function that sends push notifications. Every push — nudge,
// phase_end, test, invite — routes through here. Returns an array of
// per-subscription results and logs every attempt (user id, type, status,
// reason; never full endpoints or keys).
async function sendPush(db, log, userId, title, body, url, type) {
  if (!VAPID_CFG) {
    log.warn('push user=%d type=%s VAPID not configured - push disabled', userId, type);
    return [];
  }
  const subs = db.prepare(
    'SELECT id, endpoint, keys_json FROM push_subscriptions WHERE user_id = ?'
  ).all(userId);

  if (subs.length === 0) {
    log.info('push user=%d type=%s subs=0', userId, type);
    return [];
  }

  const payload = JSON.stringify({ title, body, icon: '/icon.svg', data: { url } });
  const results = [];

  for (const sub of subs) {
    const result = { id: sub.id, host: '', status: 0, error: null };
    try {
      const epUrl = new URL(sub.endpoint);
      result.host = epUrl.hostname;
      const pushOpts = {
        urgency: 'high',
        TTL: 3600, // 1 hour — survives brief offline and delivers while screen off
      }
      const response = await webpush.sendNotification({
        endpoint: sub.endpoint,
        keys: JSON.parse(sub.keys_json),
      }, payload, pushOpts);
      result.status = (response && (response.statusCode || response.status)) || 201;
      log.info('push user=%d type=%s status=%d host=%s', userId, type, result.status, epUrl.hostname);
    } catch (err) {
      const status = err.statusCode || 0;
      const reason = (err.body || err.message || String(err)).slice(0, 200);
      result.status = status;
      result.error = reason;
      log.warn('push user=%d type=%s status=%d reason=%s', userId, type, status, reason);
      if (status === 404 || status === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(sub.endpoint);
        log.info('push user=%d type=%s status=%d - deleted stale sub', userId, type, status);
      }
    }
    results.push(result);
  }
  return results;
}

module.exports = async function (fastify, opts) {
  const db = fastify.db;

  fastify.decorate('sendPush', (userId, title, body, url, type) =>
    sendPush(db, fastify.log, userId, title, body, url, type || 'other')
  );

  if (VAPID_CFG) {
    fastify.log.info('VAPID keys present; public key starts with: %s', VAPID_PUBLIC_KEY.slice(0, 6));
    fastify.log.info('VAPID_SUBJECT valid (starts with mailto: or https://): %s', VAPID_SUBJECT_VALID);
  } else {
    fastify.log.warn('VAPID keys not set — push notifications disabled. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.');
  }

  fastify.get('/push/vapid-public-key', async (req, reply) => {
    return reply.send({ key: VAPID_PUBLIC_KEY || '' });
  });

  fastify.post('/api/push/test', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    { const r = testPushRL(req, reply); if (r !== true) return r; }

    const delay = Math.min(parseInt(req.body && req.body.delay, 10) || 0, 60_000);

    if (delay > 0) {
      const token = crypto.randomBytes(8).toString('hex');
      const sendAt = Date.now() + delay;
      pendingTests.set(token, { status: 'pending', userId: req.session.userId, sendAt });

      setTimeout(async () => {
        try {
          const results = await sendPush(db, fastify.log, req.session.userId,
            'GrandBlue Test', 'Test notification', '/', 'test');
          pendingTests.set(token, { status: 'done', results, sentAt: Date.now() });
        } catch (err) {
          pendingTests.set(token, { status: 'error', error: err.message, sentAt: Date.now() });
        }
      }, delay);

      return reply.send({ ok: true, scheduled: true, token, sendAt });
    }

    const results = await sendPush(db, fastify.log, req.session.userId,
      'GrandBlue Test', 'Test notification', '/', 'test');
    return reply.send({ ok: true, results });
  });

  fastify.get('/api/push/test-result/:token', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const entry = pendingTests.get(req.params.token);
    if (!entry) {
      return reply.send({ ok: false, status: 'expired' });
    }
    if (entry.userId !== req.session.userId) {
      return reply.code(403).send({ ok: false });
    }
    return reply.send({ ok: true, ...entry });
  });

  fastify.get('/push/status', async (req, reply) => {
    if (!req.session.userId) return reply.send({ subscribed: false });
    const sub = fastify.db.prepare(
      'SELECT 1 FROM push_subscriptions WHERE user_id = ? LIMIT 1'
    ).get(req.session.userId);
    return reply.send({ subscribed: !!sub, vapidConfigured: !!VAPID_CFG });
  });

  fastify.post('/push/subscribe', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { endpoint, keys } = req.body;
    if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
      return reply.code(400).send({ ok: false });
    }
    if (!isAllowedPushEndpoint(endpoint)) {
      return reply.code(400).send({ ok: false, error: 'invalid endpoint' });
    }

    const existing = db.prepare('SELECT id FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
    if (existing) {
      db.prepare('UPDATE push_subscriptions SET keys_json = ? WHERE id = ?')
        .run(JSON.stringify(keys), existing.id);
      return reply.send({ ok: true });
    }

    db.prepare(
      'INSERT INTO push_subscriptions (user_id, endpoint, keys_json, created_at) VALUES (?, ?, ?, ?)'
    ).run(req.session.userId, endpoint, JSON.stringify(keys), Date.now());

    return reply.send({ ok: true });
  });

  fastify.post('/push/unsubscribe', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { endpoint } = req.body;
    if (!endpoint) return reply.code(400).send({ ok: false });

    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?')
      .run(endpoint, req.session.userId);

    return reply.send({ ok: true });
  });

  fastify.post('/group/:id/nudge/:userId', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const groupId = Number(req.params.id);
    const targetId = Number(req.params.userId);
    const senderId = req.session.userId;

    if (senderId === targetId) {
      return reply.send({ ok: false, error: 'Cannot nudge yourself' });
    }

    if (!isActiveMember(db, groupId, senderId) || !isActiveMember(db, groupId, targetId)) {
      return reply.send({ ok: false, error: 'Both users must be active members' });
    }

    const recent = db.prepare(
      'SELECT 1 FROM nudges WHERE from_user = ? AND to_user = ? AND group_id = ? AND created_at > ?'
    ).get(senderId, targetId, groupId, Date.now() - COOLDOWN_MS);

    if (recent) {
      return reply.send({ ok: false, error: 'Cooldown active. Try again later.' });
    }

    const now = Date.now();
    db.prepare(
      'INSERT INTO nudges (from_user, to_user, group_id, created_at) VALUES (?, ?, ?, ?)'
    ).run(senderId, targetId, groupId, now);

    // Real-time nudge via WebSocket — sent to the whole group; the target
    // user's client shows an in-app toast. No duplicate system notification
    // when the user is visible.
    if (typeof fastify.broadcastToGroup === 'function') {
      fastify.broadcastToGroup(groupId, {
        type: 'nudge',
        fromUserId: senderId,
        fromUsername: req.session.username || 'Someone',
        targetUserId: targetId,
      });
    }

    const senderName = req.session.username || 'Someone';
    const nudgeType = req.body && req.body.type === 'leetwars' ? 'leetwars' : 'study';
    const body = nudgeType === 'leetwars'
      ? senderName + ' says its time for another Leetcode problem!!'
      : senderName + ' calling you to study. Tap to join the session.';

    const targetUsername = db.prepare('SELECT username FROM users WHERE id = ?').get(targetId);
    const targetName = targetUsername ? targetUsername.username : String(targetId);

    fastify.log.info('nudge sender=%d target=%d', senderId, targetId);

    // Visible-app rule: if the target has a WebSocket open (app is visible),
    // skip the system notification — the WS in-app alert is enough.
    const userVisible = live.userHasConnections(targetId);
    if (userVisible) {
      fastify.log.info('push user=%d type=nudge skipped — app visible', targetId);
      return reply.send({ ok: true, visible: true, targetName });
    }

    const results = await sendPush(db, fastify.log, targetId, 'GrandBlue', body, '/group/' + groupId, 'nudge');
    const anyDelivered = results.some(r => r.status >= 200 && r.status < 300);
    if (!anyDelivered) {
      const lastError = results.find(r => r.error) || { error: 'No subscriptions found' };
      return reply.send({ ok: false, error: lastError.error, targetName });
    }
    return reply.send({ ok: true });
  });
};