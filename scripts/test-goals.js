#!/usr/bin/env node
// test-goals.js — Study step 1 checks (goals + tasks API) against a local abs instance.
// Usage: node scripts/test-goals.js [baseUrl]
// Reads SIGNUP_CODE from env. Expects the server to be running.
//
// Note: to test focus_ms we insert fake session rows straight into the SQLite
// file with better-sqlite3. There is no session API yet (that is Study step 3),
// so this is the only way to prove the SQL sum is correct.

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const Database = require('better-sqlite3');

const BASE = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/$/, '');
const SIGNUP_CODE = process.env.SIGNUP_CODE || '65667273';
const DB_PATH = process.env.ABS_DB || path.join(__dirname, '..', 'data', 'abs.db');
const RND = crypto.randomBytes(3).toString('hex');

// ── http helpers ─────────────────────────────────────────────────────────────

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

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`goals/tasks tests against ${BASE}`);
  console.log(`db: ${DB_PATH}`);
  console.log(`suffix: ${RND}\n`);

  const nameA = 'g_a_' + RND;
  const nameB = 'g_b_' + RND;
  const pw = 'test1234';

  async function register(name) {
    const r = await req('POST', '/register', { form: { username: name, password: pw, signup_code: SIGNUP_CODE } });
    assert(r.status === 302, 'register ' + name + ' got ' + r.status);
    return parseCookie(r.cookie);
  }

  const cookieA = await register(nameA);
  const cookieB = await register(nameB);
  assert(cookieA && cookieB, 'both users got a session cookie');

  // ── create + status ────────────────────────────────────────────────────────
  console.log('── Goal status ────────────────────────────────────────');

  let goalA, tasksA;
  await test('create goal with 3 tasks', async () => {
    const r = await req('POST', '/api/goals', {
      cookie: cookieA,
      body: { title: 'Goal A', tasks: ['one', 'two', 'three'] },
    });
    assert(r.status === 201, 'status ' + r.status);
    goalA = r.json.goal;
    assert(goalA.status === 'to_start', 'status is ' + goalA.status);
    assert(goalA.task_count === 3 && goalA.done_count === 0, 'counts wrong');
    assert(goalA.focus_ms === 0, 'focus_ms not 0');
    return true;
  });

  await test('GET goal returns its tasks in order', async () => {
    const r = await req('GET', '/api/goals/' + goalA.id, { cookie: cookieA });
    assert(r.status === 200, 'status ' + r.status);
    tasksA = r.json.goal.tasks;
    assert(tasksA.map(t => t.title).join(',') === 'one,two,three', 'wrong order');
    return true;
  });

  async function getGoal(id, cookie) {
    const r = await req('GET', '/api/goals/' + id, { cookie });
    assert(r.status === 200, 'GET goal status ' + r.status);
    return r.json.goal;
  }

  await test('0 done = to_start', async () => {
    const g = await getGoal(goalA.id, cookieA);
    return g.status === 'to_start' && g.done_count === 0;
  });

  await test('some done = ongoing', async () => {
    await req('PATCH', '/api/tasks/' + tasksA[0].id, { cookie: cookieA, body: { done: true } });
    const g = await getGoal(goalA.id, cookieA);
    return g.status === 'ongoing' && g.done_count === 1;
  });

  await test('all done = finished', async () => {
    await req('PATCH', '/api/tasks/' + tasksA[1].id, { cookie: cookieA, body: { done: true } });
    await req('PATCH', '/api/tasks/' + tasksA[2].id, { cookie: cookieA, body: { done: true } });
    const g = await getGoal(goalA.id, cookieA);
    return g.status === 'finished' && g.done_count === 3;
  });

  await test('unticking goes back to ongoing', async () => {
    await req('PATCH', '/api/tasks/' + tasksA[0].id, { cookie: cookieA, body: { done: false } });
    const g = await getGoal(goalA.id, cookieA);
    return g.status === 'ongoing' && g.done_count === 2;
  });

  // ── reordering ─────────────────────────────────────────────────────────────
  console.log('\n── Reordering ─────────────────────────────────────────');

  let orderGoal;
  async function titles(goalId) {
    const g = await getGoal(goalId, cookieA);
    return g.tasks.map(t => t.title);
  }

  await test('create goal for ordering', async () => {
    const r = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'Order', tasks: ['A', 'B', 'C'] } });
    assert(r.status === 201, 'status ' + r.status);
    orderGoal = r.json.goal;
    return (await titles(orderGoal.id)).join(',') === 'A,B,C';
  });

  await test('move up swaps with the previous task', async () => {
    const g = await getGoal(orderGoal.id, cookieA);
    const c = g.tasks.find(t => t.title === 'C');
    const r = await req('PATCH', '/api/tasks/' + c.id, { cookie: cookieA, body: { move: 'up' } });
    assert(r.status === 200, 'status ' + r.status);
    return (await titles(orderGoal.id)).join(',') === 'A,C,B';
  });

  await test('move down swaps with the next task', async () => {
    const g = await getGoal(orderGoal.id, cookieA);
    const a = g.tasks.find(t => t.title === 'A');
    await req('PATCH', '/api/tasks/' + a.id, { cookie: cookieA, body: { move: 'down' } });
    return (await titles(orderGoal.id)).join(',') === 'C,A,B';
  });

  await test('moving past an end is a no-op', async () => {
    const g = await getGoal(orderGoal.id, cookieA);
    const c = g.tasks.find(t => t.title === 'C'); // already first
    const r = await req('PATCH', '/api/tasks/' + c.id, { cookie: cookieA, body: { move: 'up' } });
    assert(r.status === 200, 'status ' + r.status);
    return (await titles(orderGoal.id)).join(',') === 'C,A,B';
  });

  // ── title validation ───────────────────────────────────────────────────────
  console.log('\n── Validation ─────────────────────────────────────────');

  await test('empty goal title is rejected', async () => {
    const r = await req('POST', '/api/goals', { cookie: cookieA, body: { title: '   ' } });
    return r.status === 400;
  });

  await test('goal title over 80 chars is rejected', async () => {
    const r = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'x'.repeat(81) } });
    return r.status === 400;
  });

  await test('empty task title is rejected', async () => {
    const r = await req('POST', '/api/goals/' + goalA.id + '/tasks', { cookie: cookieA, body: { title: '  ' } });
    return r.status === 400;
  });

  await test('task title over 200 chars is rejected', async () => {
    const r = await req('POST', '/api/goals/' + goalA.id + '/tasks', { cookie: cookieA, body: { title: 'y'.repeat(201) } });
    return r.status === 400;
  });

  await test('invalid status filter is rejected', async () => {
    const r = await req('GET', '/api/goals?status=nonsense', { cookie: cookieA });
    return r.status === 400;
  });

  // ── deleting ───────────────────────────────────────────────────────────────
  console.log('\n── Deleting ───────────────────────────────────────────');

  await test('deleting a goal removes its tasks but keeps its session time', async () => {
    const c = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'Doomed', tasks: ['x'] } });
    assert(c.status === 201, 'create status ' + c.status);
    const gid = c.json.goal.id;
    const tg = await getGoal(gid, cookieA);
    const tid = tg.tasks[0].id;

    const db = new Database(DB_PATH);
    db.pragma('busy_timeout = 5000');
    const uid = db.prepare('SELECT id FROM users WHERE username = ?').get(nameA).id;
    const now = Date.now();
    const info = db.prepare(
      'INSERT INTO sessions (user_id, start_ms, end_ms, goal_id, task_id, kind) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid, now - 5000, now, gid, tid, 'focus');
    const sid = info.lastInsertRowid;
    db.close();

    const del = await req('DELETE', '/api/goals/' + gid, { cookie: cookieA });
    assert(del.status === 200, 'delete status ' + del.status);
    const gone = await req('GET', '/api/goals/' + gid, { cookie: cookieA });
    assert(gone.status === 404, 'goal still readable');

    const db2 = new Database(DB_PATH);
    db2.pragma('busy_timeout = 5000');
    const row = db2.prepare('SELECT goal_id, task_id FROM sessions WHERE id = ?').get(sid);
    const taskRow = db2.prepare('SELECT id FROM tasks WHERE id = ?').get(tid);
    db2.close();
    return row && row.goal_id === null && row.task_id === null && !taskRow;
  });

  // ── limits ─────────────────────────────────────────────────────────────────
  console.log('\n── Limits ─────────────────────────────────────────────');

  await test('100 tasks per goal enforced', async () => {
    let added = 0, blocked = false;
    for (let i = 0; i < 110; i++) {
      const r = await req('POST', '/api/goals/' + orderGoal.id + '/tasks', { cookie: cookieA, body: { title: 't' + i } });
      if (r.status === 201) added++;
      else { blocked = true; break; }
    }
    assert(blocked, 'no limit hit after ' + added + ' adds');
    const g = await getGoal(orderGoal.id, cookieA);
    return g.task_count === 100;
  });

  await test('50 active goals per user enforced', async () => {
    let created = 0, blocked = false;
    for (let i = 0; i < 60; i++) {
      const r = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'cap ' + i } });
      if (r.status === 201) created++;
      else { blocked = true; break; }
    }
    assert(blocked, 'no goal cap hit after ' + created + ' creates');
    const list = await req('GET', '/api/goals?status=all', { cookie: cookieA });
    assert(list.json.goals.length === 50, 'active count is ' + list.json.goals.length);
    return true;
  });

  // ── archive / unarchive ────────────────────────────────────────────────────
  console.log('\n── Archive ────────────────────────────────────────────');

  await test('archive hides the goal from "all" and shows it in "archived"', async () => {
    const a = await req('PATCH', '/api/goals/' + goalA.id, { cookie: cookieA, body: { archived: true } });
    assert(a.status === 200 && a.json.goal.archived_at, 'archive failed');
    const all = await req('GET', '/api/goals?status=all', { cookie: cookieA });
    assert(!all.json.goals.some(g => g.id === goalA.id), 'still in all');
    const arch = await req('GET', '/api/goals?status=archived', { cookie: cookieA });
    return arch.json.goals.some(g => g.id === goalA.id);
  });

  await test('unarchive brings the goal back', async () => {
    const a = await req('PATCH', '/api/goals/' + goalA.id, { cookie: cookieA, body: { archived: false } });
    assert(a.status === 200 && !a.json.goal.archived_at, 'unarchive failed');
    const all = await req('GET', '/api/goals?status=all', { cookie: cookieA });
    return all.json.goals.some(g => g.id === goalA.id);
  });

  await test('status filters separate to_start / ongoing / finished', async () => {
    const t = await req('GET', '/api/goals?status=to_start', { cookie: cookieA });
    const o = await req('GET', '/api/goals?status=ongoing', { cookie: cookieA });
    const f = await req('GET', '/api/goals?status=finished', { cookie: cookieA });
    assert(t.status === 200 && o.status === 200 && f.status === 200, 'one filter failed');
    const bad = [...t.json.goals, ...o.json.goals, ...f.json.goals].filter(g => {
      const want = t.json.goals.includes(g) ? 'to_start' : o.json.goals.includes(g) ? 'ongoing' : 'finished';
      return g.status !== want;
    });
    return bad.length === 0;
  });

  // ── focus_ms ───────────────────────────────────────────────────────────────
  console.log('\n── focus_ms ───────────────────────────────────────────');

  await test('focus_ms sums the goal and task sessions', async () => {
    const db = new Database(DB_PATH);
    db.pragma('busy_timeout = 5000');
    try {
      const uid = db.prepare('SELECT id FROM users WHERE username = ?').get(nameA).id;
      const now = Date.now();
      const ins = db.prepare(
        'INSERT INTO sessions (user_id, start_ms, end_ms, last_heartbeat_ms, goal_id, task_id, kind, completed) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)'
      );
      // task "one" gets 60s + 30s = 90s; the goal also gets a 10s free stretch.
      ins.run(uid, now - 100000, now - 40000, goalA.id, tasksA[0].id, 'focus', 1);
      ins.run(uid, now - 40000, now - 10000, goalA.id, tasksA[0].id, 'marathon', null);
      ins.run(uid, now - 10000, now, goalA.id, null, 'marathon', null);
    } finally {
      db.close();
    }
    const g = await getGoal(goalA.id, cookieA);
    assert(g.focus_ms === 100000, 'goal focus_ms = ' + g.focus_ms);
    const task = g.tasks.find(t => t.id === tasksA[0].id);
    assert(task.focus_ms === 90000, 'task focus_ms = ' + task.focus_ms);
    return true;
  });

  // ── another user ───────────────────────────────────────────────────────────
  console.log('\n── Another user (IDOR) ────────────────────────────────');

  await test('second user cannot read the first user\'s goal', async () => {
    const r = await req('GET', '/api/goals/' + goalA.id, { cookie: cookieB });
    return r.status === 404 || r.status === 403;
  });

  await test('second user cannot rename or archive the goal', async () => {
    const r = await req('PATCH', '/api/goals/' + goalA.id, { cookie: cookieB, body: { title: 'hacked', archived: true } });
    return r.status === 404 || r.status === 403;
  });

  await test('second user cannot delete the goal', async () => {
    const r = await req('DELETE', '/api/goals/' + goalA.id, { cookie: cookieB });
    return r.status === 404 || r.status === 403;
  });

  await test('second user cannot read/change/delete a task', async () => {
    const tid = tasksA[0].id;
    const read = await req('PATCH', '/api/tasks/' + tid, { cookie: cookieB, body: { done: true } });
    const del = await req('DELETE', '/api/tasks/' + tid, { cookie: cookieB });
    const add = await req('POST', '/api/goals/' + goalA.id + '/tasks', { cookie: cookieB, body: { title: 'x' } });
    return [read, del, add].every(r => r.status === 404 || r.status === 403);
  });

  await test('goal is untouched after the other user\'s attempts', async () => {
    const g = await getGoal(goalA.id, cookieA);
    return g.title === 'Goal A' && !g.archived_at && g.task_count === 3;
  });

  // ── CSRF + auth ────────────────────────────────────────────────────────────
  console.log('\n── CSRF and auth ──────────────────────────────────────');

  await test('POST with foreign Origin is 403', async () => {
    const r = await req('POST', '/api/goals', { cookie: cookieA, body: { title: 'csrf' }, origin: 'https://evil.com' });
    return r.status === 403;
  });

  await test('PATCH with foreign Referer is 403', async () => {
    const r = await req('PATCH', '/api/goals/' + goalA.id, { cookie: cookieA, body: { title: 'csrf' }, referer: 'https://evil.com/page' });
    return r.status === 403;
  });

  await test('request without a session is 401', async () => {
    const r = await req('GET', '/api/goals');
    return r.status === 401;
  });

  await test('write without a session is 401', async () => {
    const r = await req('POST', '/api/goals', { body: { title: 'nope' } });
    return r.status === 401;
  });

  console.log('\n── Results ────────────────────────────────────────────');
  console.log(`  ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
