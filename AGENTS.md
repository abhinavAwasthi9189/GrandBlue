# abs — codebase map

## Status

Push notifications are routed through a single `sendPush` function (`server/push.js`). Every push attempt is logged: `push user=<id> type=<type> status=<code> host=<host>` (info) or `reason=<text>` (warn). Types: `nudge`, `phase_end`, `test`, `invite`, `join_request`, `accepted`, `other`. The debug page at `/push-debug` shows live diagnostics, an immediate test button, and a 1-minute delayed test (server-side `setTimeout`, results fetched via `/api/push/test-result/:token`).

**Browser-side push audit (Dec 2026):**
- `sw.js` push handler: FIXED — added `badge: '/icon.svg'`, `tag: 'grandblue'`, `renotify: true` to `showNotification` options. The handler always fires (safe for iOS).
- `sw.js` notificationclick handler: FIXED — now focuses any existing window and navigates it to `data.url` instead of requiring an exact URL match.
- SW lifecycle: OK — root-scope register, `skipWaiting`, `clients.claim`, `Cache-Control: no-cache` on sw.js.
- Subscription management: OK — permission-gated, user-scoped, `pushsubscriptionchange` handled, re-sync on page load, old endpoints replaced.
- VAPID keys: OK — browser subscribes with server's public key; server sends with matching private key.

**Server-side push audit (Dec 2026):**
- Push options: FIXED — `sendPush` now always uses `{ urgency: 'high', TTL: 3600 }` (was per-type TTL of 300 s).
- Nudge route: FIXED — now checks per-subscription delivery success (not just count). Returns `ok: false` with error when no push arrives. No longer returns `{ ok: true, noPush: true }` for no-subs case.
- Visible-app rule: FIXED — nudge skips system push when target has open WebSocket (app visible). In-app toast still fires.
- `live.js` exports `userHasConnections(userId)` for visibility check.
- Error handling: OK — all push sends are wrapped in try/catch. Server never crashes on push failure.

Server-rendered study tracker. Node + Fastify 5, SQLite via `better-sqlite3` (WAL, foreign keys ON), EJS views, `ws` for live group state, `web-push`, `argon2`. No build step: plain CSS + vanilla JS inside EJS.

## Conventions

- Every query is scoped to `req.session.userId`; group access needs an `active` membership.
- The server is the only clock (clients render from server ms).
- Rate-limit all writes. Add new routes and their security tests to `scripts/security-test.js`.
- IST weeks start Monday 00:00 (`getWeekStartIST`). Timestamps stored as UTC ms.
- All state messages include `server_now_ms`.

## Code map

| File | Purpose | Key functions | Talks to |
|---|---|---|---|
| `server/index.js` | Entry. Loads `.env`, registers all plugins, listens `127.0.0.1:PORT` (default 3000). Adds CSRF hook. | `start()` | All server files |
| `server/db.js` | Opens `data/abs.db`; additive `ALTER TABLE` migrations (safe to re-run). Tables: `users, sessions, groups, memberships, invites, push_subscriptions, nudges, solved_problems, goals, tasks, study_settings, study_runs`. | exports `db` | Everyone |
| `server/auth.js` | Register/login/logout. Argon2, optional `SIGNUP_CODE`, rate limits. Login dummy-hash timing safety. | Routes: `GET /login|/register`, `POST /login|/register|/logout` | `db.js`, `rateLimit.js` |
| `server/groups.js` | Groups CRUD, invites by code/username, join requests, admin approve/reject, 15-member cap, push notifications on invites/joins. | Routes: group pages, invite/join/approve/reject | `db.js`, `studyState.js`, `push.js`, `live.js`, `rateLimit.js` |
| `server/study.js` | Live group engine + WebSocket `/ws/group/:id`. Grace-timer session cleanup, heartbeat, `POST /group/:id/start|stop|heartbeat` (delegates to run engine). | `parseCookies`, `decodeSessionId`, upgrade handler, broadcast, cleanup interval | `studyState.js`, `runEngine.js`, `live.js`, `colors.js` |
| `server/studyState.js` | IST week/day helpers, session totals, member state for WebSocket. | `getWeekStartIST`, `weekTotalForUser`, `getMemberState`, `isActiveMember`, `weekTotalsForGroup` | `db.js` |
| `server/goals.js` | Goals/tasks JSON API. CRUD, reorder, archive, limits (50 goals, 100 tasks), `focus_ms` from sessions. Reconciliation of active runs on tick/delete. | Routes: `/api/goals/*`, `/api/tasks/*` | `db.js`, `goalData.js`, `runEngine.js`, `rateLimit.js` |
| `server/goalData.js` | Shared goal/task SQL: derived status, focus_ms, listing, chip counts. | `getGoal`, `getTasks`, `listGoals`, `statusCounts` | `db.js` |
| `server/runEngine.js` | The Pomodoro/marathon state machine. Create/start/pause/task-finished/skip/switch/undo/quit. Advance idle runs. No routes — called by route handlers. | `createRun`, `startRun`, `pauseRun`, `taskFinished`, `skipTask`, `switchTask`, `undo`, `quitRun`, `advanceRuns`, `reconcileRun`, `onGoalRemoved`, `runView`, `publicRunState`, `setSendPush`, `saveSettings`, `getSettings` | `db.js` |
| `server/studyRuns.js` | Study run, settings and summary API routes. Thin handlers calling `runEngine.js`. Version-based 409 on stale actions. | Routes: `/api/study/run*`, `/api/study/settings`, `/api/study/summary` | `db.js`, `runEngine.js`, `live.js`, `rateLimit.js` |
| `server/studyPages.js` | Page routes for Study tab. Renders EJS views. | Routes: `GET /study`, `GET /study/goal/:id`, `GET /study/run` | `db.js`, `goalData.js`, `studyState.js` |
| `server/history.js` | `/group/:id/history`, 10 weeks/page, newest first. | `formatWeekLabel` | `db.js`, `studyState.js` |
| `server/stats.js` | `/api/me/stats`: today, week, streak, best week, last 8 weeks, last 7 days, LeetCode XP. | `getTodayTotal`, `getStreak`, `getBestWeek`, `getLast8Weeks`, `getLast7Days` | `db.js` |
| `server/leetwars.js` | LeetCode GraphQL polling (20 min) into `solved_problems`; XP Easy 10 / Medium 25 / Hard 50; leaderboard, daily chart, recent solves. | `pollUser`, `startPoller`, `getDailyLeetwars`, `getLeaderboard` | `db.js`, `rateLimit.js` |
| `server/push.js` | Web Push subscribe/unsubscribe/test (immediate + delayed) + unified `sendPush` (routes nudge, phase_end, test, invite all through it). Restricted to known push hosts. VAPID no-ops when keys missing. Logs every push: user id, type, status, reason (never endpoints/keys). Delayed tests stored in memory, fetched via `/api/push/test-result/:token`. | `sendPush`, `requireAuth`, `isAllowedPushEndpoint`. Decorates `fastify.sendPush`. Deleted stale subs on 404/410. | `db.js`, `studyState.js`, `rateLimit.js` |
| `server/live.js` | Shared WebSocket connection registry and fan-out (broadcast to group, user, or user run). Moved out of `study.js` for plugin encapsulation. | `addConnection`, `removeConnection`, `broadcast`, `broadcastUser`, `broadcastUserRun` | WebSocket connections |
| `server/rateLimit.js` | In-memory per-IP fixed-window limiter. Option for JSON error responses. | `module.exports` (factory) | Any route plugin |
| `server/colors.js` | 15 group member colours, first-free-index assignment. | `assignColorIndex`, `GROUP_COLORS` | `groups.js`, `study.js` |
| `views/_layout.ejs` | Shared layout: sidebar/tab bar (**Groups · Study · You**), head, run bar markup. | — | All page views |
| `views/_layout_close.ejs` | Shared layout closing: run bar JS (`window.absMiniTimer`, `window.absRunLabel`), `absConfirm()`, `absStartRun()` | — | All page views |
| `views/_head.ejs` | Shared `<head>` with meta, CSS, manifest. | — | All page views |
| `views/study-home.ejs` | Study home page: quick start row, totals strip, goal cards with filter chips, FAB, active-run banner. | — | `GET /study` |
| `views/study-goal.ejs` | Goal page: checklist with checkboxes, task time, "⋯" menus, add-task field, sticky task bar (Pomodoro/Marathon), celebration, confetti. Desktop right panel. | — | `GET /study/goal/:id` |
| `views/study-run.ejs` | Run screen (full-screen, no tab bar): work box, "Tasks left" sheet, big Start/Pause/Resume button with SVG ring, phase info, Task finished / Skip task, settings sheet, Undo toast, summary card, celebration, phase-alert, notification hint, Reconnecting strip. Mode-aware (Pomodoro or Marathon). | — | `GET /study/run` |
| `views/group.ejs` | Group page: Members tab (live list, status dots, nudge, admin controls, join requests), timer Start/Stop delegating to run engine, run-state-aware pill. | — | `GET /group/:id` |
| `views/group-study.ejs` | Group Study tab: week picker, leaderboard, comparison line graph, past weeks table. | — | `GET /group/:id/study` |
| `views/leetwars.ejs` | Group Leetwars tab: LC link/unlink, quota card, XP leaderboard, daily XP chart, behind-on-quota, recent solves feed. | — | `GET /group/:id/leetwars` |
| `views/group-settings.ejs` | Group settings (admin): name, quota, invite codes, members list, delete group. | — | `GET /group/:id/settings` |
| `views/home.ejs` | Groups tab (landing for `/groups`): group cards, invites, join-with-code, FAB. Onboarding popups. | — | `GET /groups` |
| `views/you.ejs` | You tab: avatar, stats (study + LeetCode sections), settings (notifications, install PWA, change password, logout). | — | `GET /you` |
| `views/{login,register,join,create-group}.ejs` | Auth and group creation screens. | — | Respective routes |
| `views/{history,change-password,404,error,push-debug}.ejs` | Extra screens. | — | Respective routes |
| `public/css/tokens.css` | CSS variables: colours, spacing, radii, fonts. Dark/light theme. | — | `app.css` |
| `public/css/app.css` | All component styles: layout, goal grid (desktop panel), filter chips, run screen ring, phase-alert, notif-hint, celebration, confetti, dialogs. | — | Page views |
| `public/vendor/chart.umd.min.js` | Chart.js v4 (bundled, no CDN). | — | `group-study.ejs`, `leetwars.ejs`, `you.ejs` |
| `web/dist/` | PWA files: `sw.js`, `site.webmanifest` (`start_url: /study`), icons. | — | Manifest link in head |
| `scripts/test-goals.js` | 31 checks: goals/tasks API, status transitions, reorder, cascade, limits, focus_ms, cross-user, CSRF, auth. | — | Live server at `http://127.0.0.1:3000` |
| `scripts/test-runs.js` | 38 checks: run engine (fake clock), full Pomodoro cycle, pause/resume, skip rotation, undo, idle, stale version, group delegation, WebSocket fields. | — | Live server or direct DB |
| `scripts/security-test.js` | Security checks: auth, IDOR, stale version, HTML escaping, group visibility, CSRF, referrer policy. | — | Live server at `http://127.0.0.1:3000` |
| `data/` | `abs.db` (SQLite, gitignored), `avatars/` (generated PNGs). | — | `db.js` |
