# abs — codebase map (read first)

Server-rendered study tracker. Node + Fastify 5, SQLite via `better-sqlite3` (WAL, foreign keys ON), EJS views, `ws` for live group state, `web-push`, `argon2`. No build step: plain CSS + vanilla JS inside EJS.

- `server/index.js` — entry. Loads `.env` by hand; requires `SESSION_SECRET`. Registers helmet CSP, static (`web/dist` then `public/`), in-memory session (7-day cookie), EJS, a `no-store` cache hook, then `auth, groups, study, history, push, leetwars, stats`. Decorates `fastify.db`. Listens 127.0.0.1:PORT (default 3000).
- `server/db.js` — opens `data/abs.db`; tables `users, sessions, groups, memberships, invites, push_subscriptions, nudges, solved_problems`; additive `ALTER TABLE` migrations (safe to re-run).
- `server/studyState.js` — the clock. `sessions` rows are truth: an open row has `end_ms NULL`. Day/week totals come from clamped SQL `MAX(0, MIN(end,windowEnd) - MAX(start,windowStart))`. IST weeks start Monday 00:00 (`getWeekStartIST`).
- `server/study.js` — live group engine + WebSocket `/ws/group/:id` (cookie + active-member check). `POST /group/:id/start|stop|heartbeat` open/close a session row; `broadcastToGroup`/`broadcastUser` push `state`/`update`/`nudge`. 60s timer force-closes sessions open past `MAX_SESSION_HOURS` (default 6) after disconnect.
- `server/groups.js` — groups, invites, join requests, admin approve/reject, roles, max 15 active members, colors.
- `server/auth.js` — register/login/logout, argon2, optional `SIGNUP_CODE`, rate limits. Login verifies a dummy hash when the user is missing (timing safety).
- `server/history.js` — `/group/:id/history`, 10 weeks/page, newest first.
- `server/stats.js` — `/api/me/stats`: today, week, streak, best week, last 8 weeks, last 7 days, LeetCode XP.
- `server/leetwars.js` — polls LeetCode GraphQL every 20 min into `solved_problems`; XP Easy 10 / Medium 25 / Hard 50; leaderboard + daily chart.
- `server/push.js` — Web Push subscribe/unsubscribe/test + group nudges (10-min cooldown); endpoints restricted to known push hosts.
- `server/rateLimit.js` — in-memory per-IP fixed-window limiter for writes. `server/colors.js` — 15 colors, first free index.
- `views/` — EJS. `_layout.ejs` (sidebar/tab bar + mini-timer markup), `_layout_close.ejs` (mini-timer JS, `window.absMiniTimer`), `_head.ejs`. Tab bar today is only **Groups | You**.
- `public/css/{tokens,app}.css`, `public/vendor/chart.umd.min.js`, `web/dist/` (PWA `sw.js`, manifest, icons), `scripts/security-test.js`, `data/` (db + avatars).

Conventions: every query is scoped to `req.session.userId`; group access needs an `active` membership; the server is the only clock (clients render server ms); rate-limit writes; add new routes to `scripts/security-test.js`.

Status: the Study-tab spec below (goals, tasks, Pomodoro, marathon, `study_runs`, `study_settings`) is **not built yet** — no such tables/routes/views exist. `server/study.js` is only the group live-session engine today.

# abs: Study tab (goals, tasks, Pomodoro, marathon)

Read together with specs.md and ui-spec.md. This adds a centre tab. Groups and You stay as they are. Backend rules in specs.md still apply (IST weeks, server is the only clock, limits enforced on the server).

## Decisions already made with the owner (do not change)
- Only focus time counts toward a person's total study time. Breaks, paused time and waiting time never count. Pomodoro focus time and marathon time are the same kind of study time: weekly totals, history, graphs and leaderboards include both.
- While someone's Pomodoro is active, the rest of their group sees them as in a session. During a break they show as "on a break" (not counted).
- **Marathon is the Pomodoro screen without the settings and without phases.** Same box on top with the task, same big Start/Pause button, same Task finished and Skip task buttons. The only differences: no settings, and the clock is a stopwatch that counts up instead of a timer that counts down. People keep going and tick tasks as they go. A marathon never asks "did you finish this task?".
- **Quit** (on both Pomodoro and Marathon) just ends the run. Time studied so far is kept, tasks already done stay done, the rest stay unchecked. It asks one "Are you sure?" confirmation and nothing else.
- A run only goes through the **unchecked** tasks of its goal. The goal page itself still lists every task (done ones struck through). Restarting a goal is just starting a new run on it; there is no reset.
- The group page stays exactly as people know it. Its Start/Stop is a marathon, and it is the same thing underneath as the quick Marathon on the Study tab (one backend).
- Study home has quick **Pomodoro** and **Marathon** options at the top that need no goal.
- The app opens on the Study tab.

## What it is
- The bottom bar becomes **Groups | Study | You**, with Study in the centre. Groups is about company and competition. Study is the personal tab: goals, tasks, and timed focus. Pomodoro and marathon are both started from Study (and a marathon can still be started from the group page).

## Concepts
- **Goal**: a titled list of tasks. Private to its owner in v1 (groups never see goals or task names).
- **Task**: a checklist item in a goal, with a position, done or not done.
- **Goal status** is derived from its tasks and never stored:
  - To start: no task is done (also when the goal has no tasks yet)
  - Ongoing: some tasks done, not all
  - Finished: at least one task and all tasks done
  Ticking or unticking a task changes the status at once, whether done by hand or by the timer. After a Quit the goal is Ongoing if some tasks were done.
- **Run**: the user's one active study activity, either `marathon` or `pomodoro`.
  - A **goal run** is tied to a goal and a current task. It only ever uses the goal's unchecked tasks, in list order.
  - A **quick run** has no goal and no task ("free study"). It works the same way minus anything that needs a goal.
- A user has at most one run at a time, across every group. Starting a second one asks to end the first.

## Screens (mobile first; desktop uses the same HTML with CSS)

### Study home (the landing tab)
- Top bar "Study".
- **Quick start row at the very top**: two large buttons side by side, **Pomodoro** and **Marathon**, no goal needed.
  - Marathon: creates a quick marathon run, starts it at once and opens the Marathon screen.
  - Pomodoro: creates a quick Pomodoro run and opens the Pomodoro screen in the Ready state (one tap on the big button starts it; the settings gear is available first).
- Totals strip under it: "Today 1h 20m", "This week 6h 05m" (from the sessions table).
- If a run is active, a banner shows mode, phase and time left (or elapsed); tapping it opens the run screen.
- Filter chips: All, To start, Ongoing, Finished, Archived (with counts).
- Goal cards: title, status chip (To start = grey, Ongoing = amber, Finished = green with a check), "3 of 7 tasks", a progress bar, and total focused time on this goal ("3h 10m"). Finished goals sit at the bottom of "All".
- Floating "+" above the tab bar opens a bottom sheet "New goal": title, plus a list where the user adds tasks (Enter adds another), then Create.
- Empty state: "No goals yet. Make one and break it into tasks, or just start a Pomodoro or Marathon above."

### Goal page
- Header: back, goal title (tap to rename), menu (rename, archive or unarchive, delete with confirmation). Status chip, progress and total focused time under it.
- Checklist showing every task. Each row: a checkbox on the left (tap = done / not done), the task title, the focused time on that task when there is some, and a "..." menu: edit, move up, move down, delete. Done tasks are struck through and keep their place.
- Tapping the title of an **unchecked** task selects it (accent border). Done tasks can't be selected.
- "Add a task" field at the bottom of the list.
- When a task is selected, a sticky bar above the tab bar shows "Selected: <task>" with two buttons: **Pomodoro** and **Marathon**. The first unchecked task is selected by default. If every task is done, the bar says "Goal finished. Add a task to keep going."
- When a tick makes the goal Finished, show the celebration once.

### Pomodoro screen (full screen, no tab bar)
- Top: back arrow (leaves the screen, the run keeps going and the mini timer bar shows it) and a **Quit** button on the right.
- A bordered box shows what you are working on: the goal name (small), the current task (large), and "3 left" when there are more unchecked tasks. For a quick run it simply says "Free study". A settings (gear) icon sits at one side of this box. **Tapping the box opens "Tasks left"**, a sheet that lists only the unchecked tasks of the goal in order; tapping one makes it the current task, and a tick next to it marks it done. The sheet is hidden in a quick run.
- Centre: one large round button (Start / Pause) with a circular progress ring around it that fills as the phase runs, and the remaining time as m:ss below. Under that: the phase name (Focus, Short break, Long break) and "Session 2 of 4" with dots. Ring colour by phase: focus = accent, short break = green, long break = blue.
- Button states: Ready shows Start; Running shows Pause; Paused shows Resume; Waiting (a phase just ended) shows "Start break" or "Start session", and the time shows the next phase's full length.
- Below the ring, two buttons side by side: **Task finished** and **Skip task**. Both are hidden in a quick run.
  - Task finished: marks the current task done (it ticks in the checklist), moves on to the next unchecked task, and the clock keeps running. A short Undo toast (5 seconds) appears. If it was the last unchecked task, the run ends and the goal-complete celebration shows.
  - Skip task: leaves the task unchecked and moves to the next unchecked task for this run, with the same Undo toast. Skipped tasks come back after the others. If it is the only task left, show "This is the only task left".
- Settings sheet (gear): focus minutes, short break minutes, number of sessions, long break minutes, sessions before a long break. Number steppers with limits. Saved as the user's defaults; changes apply from the next phase of the current run.
- **Quit** shows "Quit this session? Time studied so far is kept and finished tasks stay finished." with Quit and Keep going. Quit ends the run at once.
- If the connection drops, the clock keeps drawing from the last known end time, the buttons are disabled and a "Reconnecting" strip shows; everything resyncs when it is back.
- End of run: a summary card (focus time, tasks finished) with "Back".

### Marathon screen (the same screen, simplified)
- Same layout as the Pomodoro screen: back arrow and **Quit** on top, the same box (goal, current task, "3 left", or "Free study"), the same "Tasks left" sheet, and the same two buttons Task finished and Skip task below (hidden in a quick run), with the same Undo toast and goal-complete celebration.
- **No settings icon, no phases, no sessions dots, no breaks.**
- The big round button is Pause / Resume. Marathon starts the moment it is created, so there is no Ready state.
- The clock is a **stopwatch**: it counts up from 0 as h:mm:ss. The ring around the button does not fill; it makes one full sweep every 60 seconds like a second hand (a still ring while paused).
- It never asks whether the task is finished. Quit works exactly as on the Pomodoro screen.
- Paused time is not counted. After `RUN_IDLE_HOURS` paused it ends by itself.

### Mini timer bar
The bar from ui-spec.md shows the run: mode, phase, time left (Pomodoro) or elapsed (marathon). Tapping it opens the run screen.

### Group page (existing UI stays as people know it)
- The Start/Stop button works exactly as it does today (Stop ends it at once, no confirmation, as now). Underneath it starts and stops a quick marathon run in the same engine, so a marathon started here shows in Study (banner and mini bar) and one started in Study shows here. Stopping from either place stops it, with the same result as Quit. The old URLs (`POST /group/:id/start`, `/stop`, `/heartbeat`) keep working and delegate to the engine.
- While the user has a Pomodoro active, or a marathon that is paused, the Start/Stop button is replaced by a pill ("Pomodoro · Focus 12:31 left", "Marathon · paused") that opens the run screen.
- What other members see in the live list (no goal or task names, ever):
  - Marathon running: green dot, "Studying", running timer (as today).
  - Marathon paused: muted dot, "Studying · paused".
  - Pomodoro focus: green dot, "Pomodoro · session 2 of 4", countdown of the focus phase.
  - Pomodoro break: amber dot, "Pomodoro · on break", countdown of the break.
  - Pomodoro paused: muted dot, "Pomodoro · paused".
  - Pomodoro waiting for the next phase: muted dot, "Pomodoro · waiting".
  - No active run: "last studied X ago".
- Weekly totals, leaderboards, history and graphs read the same `sessions` rows, so they include Pomodoro focus time with no extra work.

### You tab addition
A small "Study" section: focus time today and this week, Pomodoros completed this week, tasks done this week, goals finished.

## Pomodoro rules
- Defaults and allowed ranges: focus 25 min (1-180), short break 5 (1-60), long break 15 (1-120), sessions 4 (1-12), sessions before a long break 4 (2-8). Validate on the server.
- Order: Focus 1, short break, Focus 2, ... After every N-th focus session (N = sessions before a long break) the break is a long break. The last focus session ends the run with no break after it.
- Nothing starts by itself. When a phase ends the run goes to **waiting** and the next phase begins only when the user taps. Waiting time is not counted anywhere.
- Pause keeps the remaining time. Resume sets a new end time from now.
- Idle rule: a run (Pomodoro or marathon) that stays paused, or a Pomodoro that stays waiting, for more than `RUN_IDLE_HOURS` (env var, default 2) ends by itself (reason `idle`).
- End reasons: `goal_done` (every task of the goal is done), `sessions_done` (Pomodoro, all sessions finished), `quit` (the user quit or stopped), `idle`, `goal_removed` (its goal was deleted or archived).
- A quick run has no tasks, so it ends only by `sessions_done`, `quit` or `idle`.
- If the user quits during a focus phase, the time already studied in that phase still counts (it is the real time studied).

## Run lifecycle and edge cases
- Closing the app ends nothing. A running marathon follows the Part 3 max-session cap if it exists. A Pomodoro phase ends by itself and the run then waits.
- **Only unchecked tasks:** a goal run starts at the selected unchecked task and then goes through the other unchecked tasks in list order, wrapping around. Done tasks never appear in the run screen or the "Tasks left" sheet. A done task can't start a run.
- **Restarting a goal** is just starting a new run on it. Tasks done earlier stay done, and the run only uses the unchecked ones. A goal with no unchecked tasks can't start a run.
- **Quit** (reason `quit`): closes the open session row at that moment, ends the run, and leaves every task exactly as it is. No dialog about tasks.
- If the current task is ticked or deleted from the checklist while a run is going, the run moves to the next unchecked task. If none is left, the run ends with `goal_done`. Adding tasks during a run is fine and they join the queue.
- Deleting or archiving a goal with an active run asks for confirmation and ends the run.
- After a server restart runs are rebuilt from the database. Phases that ended while the server was down are advanced on the first tick, and their sessions are closed at the original phase end time, not the restart time.
- Two devices on one account share the same run. Every run has a `version` number that goes up on each change. Actions send the version they saw; if it is stale the server answers 409 and the client refetches. This also stops double taps from doing things twice.
- A marathon or Pomodoro that is open at migration time (an open row in `sessions` with no run) is converted into a quick marathon run so nothing is lost.

## Time accounting
- Each focus stretch is a row in the existing `sessions` table, with `run_id`, `goal_id`, `task_id`, `kind` (`focus` or `marathon`) and `completed` (1 when a Pomodoro focus phase ran to its natural end). Pause closes the row, Resume opens a new one. Breaks, paused time and waiting time are never counted.
- When the current task changes (Task finished, Skip task, switching in "Tasks left"), the open row is closed and a new one opens at the same instant with the new `task_id`. There is no gap, so totals don't change, and time per task stays exact.
- When a Pomodoro focus phase ends, its row is closed at exactly `phase_ends_ms`, even if the phone was asleep or the app closed.
- A marathon is one or more rows (a new one after each pause or task change), all with `kind = marathon`.
- Timing is server-authoritative: the server stores `phase_ends_ms` for Pomodoro and the start time of the current stretch for a marathon. The client draws the ring and the time from the server clock. No heartbeats are needed, and nothing depends on the phone staying awake.

## Notifications
- A server job runs every second and advances every running Pomodoro whose `phase_ends_ms` has passed: closes the session row, sets the run to waiting (or ended after the last session), and sends a Web Push to that user's devices. Messages stay generic, never include goal or task names:
  - "Focus session done. Time for a break."
  - "Break over. Ready for the next session?"
  - "All sessions done. Nice work."
- Marathon has no phase end, so it sends nothing.
- Send each notification once, using `notified_key = run_id:phase_index`.
- Tapping a notification opens the run screen.
- When the app is open at phase end: a short chime (audio is unlocked by the Start tap), vibration where supported, and an on-screen alert. A mute switch in the settings sheet.
- Push is best-effort. If the user has not allowed notifications, the Pomodoro screen shows a "Turn on notifications" hint.
- Dependency: background alerts only work once Web Push itself works (see fix-prompts.md Part 2).

## Celebration
When a goal becomes Finished, by the timer or by ticking the last task, show a full-screen "Goal complete" card with confetti (CSS or a small canvas script, no new dependency, off when the user prefers reduced motion), the goal name, tasks done and total focus time on it. Show it once per transition into Finished. Finishing all sessions of a quick Pomodoro shows the summary card without confetti.

## Landing tab
After login, and when the installed app opens, the user lands on Study. Set the PWA manifest `start_url` to `/study`, and make `/` redirect to `/study` for logged-in users. (Installed apps may need to be reinstalled before a new start_url takes effect, especially on iPhone.)

## Data (SQLite additions; migrations safe to run twice, no data loss)
- `goals(id, user_id, title, created_at, archived_at NULL)`
- `tasks(id, goal_id, user_id, title, position, done_at_ms NULL, created_at)`
- `study_settings(user_id PRIMARY KEY, focus_min, short_break_min, long_break_min, sessions_total, sessions_per_long_break, mute_alerts)`
- `study_runs(id, user_id, goal_id NULL, task_id NULL, mode, status, phase, phase_index, phase_started_ms, phase_ends_ms, remaining_ms, focus_done, settings_json, skipped_json, notified_key, version, created_at, ended_at, end_reason)`
  - `mode`: `pomodoro` or `marathon`
  - `status`: `ready`, `running`, `paused`, `waiting`, `ended` (a marathon only uses `running`, `paused`, `ended`)
  - `phase`: `focus`, `short_break`, `long_break` (while waiting, the phase that is next). A marathon always has phase `focus`.
  - `goal_id` NULL means a quick run
  - `settings_json`: copy of the settings when a Pomodoro run started (empty for marathon)
  - `end_reason`: `goal_done`, `sessions_done`, `quit`, `idle`, `goal_removed`
- `sessions`: add nullable `run_id`, `goal_id`, `task_id`, `kind`, `completed` (additive only)
- Indexes: `goals(user_id)`, `tasks(goal_id, position)`, `sessions(run_id)`, `study_runs(status, phase_ends_ms)`, and a unique partial index `study_runs(user_id) WHERE ended_at IS NULL` so a user can have only one active run.

## API (JSON, session cookie, CSRF like the rest; every query filtered by the logged-in user's id)
- `GET /api/goals?status=all|to_start|ongoing|finished|archived`, `POST /api/goals`, `GET /api/goals/:id`, `PATCH /api/goals/:id`, `DELETE /api/goals/:id`. Goals include their task counts and `focus_ms`; tasks include `focus_ms`.
- `POST /api/goals/:id/tasks`, `PATCH /api/tasks/:id` (title, done, move up or down), `DELETE /api/tasks/:id`
- `GET /api/study/settings`, `PUT /api/study/settings`
- `GET /api/study/summary` (today, this week, Pomodoros completed this week, tasks done this week, goals finished)
- `GET /api/study/run` (current run or null, with `server_now_ms`, `version`, and for a goal run the list of unchecked tasks in run order)
- `POST /api/study/run` (mode, and optionally goal_id and task_id; without them it is a quick run; the task must be unchecked)
- `POST /api/study/run/start` (begin, resume, or start the next phase), `/pause`, `/task-finished`, `/skip-task`, `/switch-task` (task_id), `/undo` (last task-finished or skip), `/quit`. All take the `version` they saw.
- Group page: `POST /group/:id/start`, `/stop`, `/heartbeat` keep their URLs and delegate to the engine (`/stop` behaves like quit).
- Group WebSocket state and update messages gain: `mode`, `run_state` (`focus`, `break`, `paused`, `waiting`, `marathon`), `session_no`, `sessions_total`, `phase_ends_ms`. Never goal or task names.
- Pages: `GET /study`, `GET /study/goal/:id`, `GET /study/run`
- A user's own WebSocket channel pushes `run_update` events. Without it, the client refetches `GET /api/study/run` when the page becomes visible and every 15 seconds while it is visible.

## Limits and security
- Max 50 active goals per user, 100 tasks per goal. Goal title up to 80 characters, task title up to 200. Reject empty or whitespace-only titles.
- Rate limits on every write route, and a tighter one on run start.
- A user can only see or change their own goals, tasks, runs and settings. A task can only be used in a run for its own goal.
- Group members can only learn the fields listed above about someone's run, only for members of the same group.
- Escape all output in EJS. No inline scripts if a CSP is in place.
- Add every new route to SECURITY.md and to scripts/security-test.js.

## Not in v1
Sharing goals or the current task with groups (an opt-in switch later), auto-starting the next phase, deadlines, recurring tasks, subtasks, per-task time estimates, drag-and-drop reordering, choosing the alarm sound, per-goal charts.
