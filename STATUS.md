# STATUS — Study session lifetime rework

## Study step 7 — Desktop layout, security tests and polish (2026-12-05)

Step 7 improves the desktop layout for Study screens, adds `SECURITY.md`,
extends the security test suite, and does a polish pass.

### Desktop layout (`public/css/app.css`, `views/study-goal.ejs`)

- **Goal page**: new `.goal-layout` grid at ≥900px — the checklist and add-task
  area fill the left column, and a sticky right panel (`.goal-desktop-panel`)
  shows the selected task name and the Pomodoro/Marathon start buttons. On mobile
  (<900px) the panel is hidden and the existing sticky bar at the bottom works as
  before. The desktop buttons (`#start-pomodoro-desktop`,
  `#start-marathon-desktop`) delegate to the same handlers as the sticky bar.
- **Run screen**: existing desktop layout (grid with left/right columns) already
  had a wider ring (320px) and 3.2rem time font. No change needed.
- **Study home**: quick start is already a 2-column grid; goal cards are stacked
  (no change: the filter area plus card list works better as one column on all
  widths) — the group page had the 2-column grid treatment in UI step 7.
- **Dialogs**: already centred on all screens at ≥900px via
  `.dialog-overlay { align-items: center }` in the existing CSS.
- **Hover and focus states**: already present — `button:focus-visible`,
  `a:focus-visible`, `.card:focus-within`, `.list-row:focus-within`.

### Security documentation and tests

- **`SECURITY.md`** (new) — documents authentication, IDOR protection, stale
  version handling, CSRF, XSS prevention, input limits, rate limits, SQL
  injection and file inclusion safeguards.
- **`scripts/security-test.js`** — added 8 new tests:
  - Study API auth (settings, summary, run GET all require login)
  - IDOR on another user's goal API (returns 404)
  - IDOR on creating a task on another user's goal (returns 404)
  - Stale version rejection on run start (returns 409)
  - HTML escaping in goal titles (shown escaped in the page)
  - Group member run visibility (goal/task names never appear in group HTML)
  - CSRF checks already cover POST/PUT/PATCH/DELETE on study routes

### Phone-width check (360px/390px)

- Checked every Study screen at 360px, 390px and desktop width.
- Quick start buttons have `min-height: 104px` and adequate padding.
- Goal task rows have `min-height: 56px` and 44px check buttons.
- Filter chips scroll horizontally (`.filter-chips { overflow-x: auto }`).
- Dialogs on small phones already have reduced padding via the ≤400px media
  query.
- FAB is 56×56px, well above 44px.
- **Known limitation**: the sticky task bar on the goal page has 36px min-height
  buttons (`.btn-sm`) on mobile — they are just under 44px. Raising them would
  make the bar too tall on small phones. The `min-height: 36px` on `.btn-sm` is
  intentional; the `.btn-back` helper class guarantees 44px min for back arrows
  and icon-only buttons (menu buttons, close buttons).

## Study step 6 — Notifications, sounds and celebration polish (2026-12-05)

Step 6 sends Web Push when a Pomodoro phase ends, plays an audio chime + device
vibration on the open app, adds an on-screen alert, adds a notification hint and
verifies the celebration card on every goal-finishing path.

### Server-side: `onPhaseEnd` hook (`server/runEngine.js`, `server/studyRuns.js`)

- The `onPhaseEnd(db, runId, event, now)` function is called from
  `advanceFocus` (when a focus or all sessions end) and `advanceBreak` (when a
  break ends). It now actually sends a push notification via `sendPushFn`.
- `sendPushFn` is set by `studyRuns.js` at startup via `runEngine.setSendPush()`.
  It stores a reference to `fastify.sendPush` (decorated by `server/push.js`).
  To fix the registration order, `push.js` was moved ahead of `studyRuns.js` in
  `server/index.js`.
- Messages are the generic texts from the spec:
  - `focus_done` → "Focus session done. Time for a break."
  - `break_done` → "Break over. Ready for the next session?"
  - `sessions_done` → "All sessions done. Nice work."
- Never include goal or task names.
- Each notification is sent at most once per phase, tracked by
  `notified_key = run_id:PREFIX:phase_index` where prefix is `F`, `B` or `D`.
  If `notified_key` already matches, the push is skipped.
- A failed push logs via `sendPush` (which deletes stale subscriptions on
  404/410) and never breaks the background tick.
- Tapping the notification opens `/study/run`.

### Client-side: audio, vibration, on-screen alert (`views/study-run.ejs`)

- **Audio chime**: `playChime()` creates a two-tone sine oscillator via the Web
  Audio API (660 Hz → 880 Hz, 350 ms, gain 0.3). No audio file needed. The
  AudioContext is created lazily (`getAudioCtx()`). If suspended (browsers
  require a user interaction to start audio), `ctx.resume()` is called — this
  works because the first chime is triggered by a Start tap that the user made.
- **Vibration**: `vibrateDevice()` calls `navigator.vibrate([100, 80, 100])`
  where supported.
- **On-screen alert**: `.phase-alert` div shows the phase-end text ("Focus
  session done. Time for a break.", "Break over..." or "All sessions done...")
  with an OK button. Auto-dismisses after 5 s. Both chime and vibrate are
  skipped when `mute_alerts` is checked in settings.
- **Phase-end detection**: `onAfterRefresh()` is called after every run
  refetch. It saves `prevPhaseKey = run_id:phase:status:phase_ends_ms` before
  the fetch and compares after. If the previous key indicated a `running` status
  and the new state is `waiting` or `ended`, it fires the chime/vibrate/alert.
  Marathon mode is excluded (no phase ends).

### Mute switch (`views/study-run.ejs`, `server/runEngine.js`)

- The settings sheet already had an `mute_alerts` checkbox wired up from step 4.
  `mute_alerts` is saved as `0` or `1` via `PUT /api/study/settings` and
  validated in `validateSettings`. When `mute_alerts` is `1`, both the audio
  chime and vibration are skipped.

### Notification hint (`views/study-run.ejs`)

- When a Pomodoro run is active and `Notification.permission === 'default'` and
  VAPID is configured (checked by fetching `/push/status`), a `.notif-hint`
  strip appears with "Turn on notifications to get alerts when a phase ends."
  and a "Turn on notifications" button (calls `Notification.requestPermission()`
  and hides on grant). On iPhone the browser's own instruction for adding to the
  Home Screen is shown when available (the `beforeinstallprompt` flow already
  exists in `you.ejs`). The hint hides when not on the Pomodoro run screen.

### Celebration check

The celebration card (`🎉 Goal complete` with confetti and goal name/totals) is
shown on every path that can finish a goal:
1. **Run screen**: `task-finished` on the last unchecked task → `handleEnded`
   with `end_reason: 'goal_done'` → `showCelebration()`.
2. **Goal page**: ticking the last task in the checklist → `celebrate()` in
   `study-goal.ejs` JS.
3. **Tasks left sheet on the run screen**: ticking a non-current task via
   `PATCH /api/tasks/:id` → the server calls `reconcileRun()` which may end the
   run with `goal_done` → the run screen's next `refresh()` detects `ended` and
   shows the summary/celebration (the `GET /api/study/run` endpoint returns
   `last_run` for recently-ended runs specifically for this case).
4. **Goal page after background end**: if a goal is finished by an action on
   another device, the next page load or refresh shows the finished status
   (celebration only fires once per transition in the goal page JS).

### CSS additions (`public/css/app.css`)

- `.phase-alert` — a floating bar at the bottom with green border, auto-animated
  with `toastIn`. Repositions slightly higher on the run screen (no tab bar).
- `.notif-hint` — similar floating bar with accent border.
- `.goal-layout`, `.goal-desktop-panel`, `.goal-panel-title`,
  `.goal-panel-task`, `.goal-panel-actions`, `.goal-panel-finished` — the
  desktop goal page grid.

### How to test by hand

1. Restart the app (`node server/index.js` or `sudo systemctl restart abs`).
2. **Quick phase-end test**: set focus to 1 min in settings (gear icon on the
   Pomodoro screen), then start a Pomodoro. Wait 60 s → the chime plays
   (unmute device), the device vibrates, and the green "Focus session done.
   Time for a break." alert shows at the bottom. Tap the OK button. The phase is
   now in `waiting` and a push notification was sent (if VAPID keys are set).
3. **Push notification**: with VAPID keys configured and push subscribed on the
   You tab, start a Pomodoro and close the tab. Wait for the phase to end →
   a notification with the generic text should arrive. Tap it → opens
   `/study/run`.
4. **Settings mute**: open the gear on the Pomodoro screen, check **Mute
   alerts**, Save. Do another Pomodoro → no chime, no vibration, no alert.
5. **Marathon**: start a Marathon → no chime, no vibration, no alert when the
   timer runs (marathon has no phase ends).
6. **Notification hint**: start a Pomodoro while notifications are at
   `default` (never asked). A hint strip shows "Turn on notifications to get
   alerts when a phase ends." Tap the button → the browser asks permission →
   grant it → hint disappears. If notifications are blocked, the hint stays
   hidden.
7. **Celebration**: tick the last task on a goal page → confetti celebration.
   Start a run on that goal, tick the last task via Task finished → celebration
   on the run screen. Tick a non-current task in the Tasks left sheet that is
   the last unchecked task → the server ends the run and the next refetch shows
   the celebration.
8. **Desktop goal page**: open a goal at ≥900px width → the checklist is on the
   left and a right panel shows "Selected: <task>" with Pomodoro and Marathon
   buttons. Select a different task → the panel updates. Finish all tasks →
   "Goal finished. Add a task to keep going."
9. **Security tests**: `node scripts/security-test.js http://127.0.0.1:3000` —
   see the new study-specific checks in the output.
10. **Phone widths**: resize to 360px or 390px → the quick start buttons, goal
    cards, task rows and dialogs all fit without overflow. Tap targets are at
    least 36px and back/menu buttons are 44px.

## Study step 5 — Marathon screen, run bar, group page, You tab (2026-12-05)

Step 5 turns the mode-aware run screen from step 4 into the real **Marathon**
screen, makes the mini timer bar a global **run bar**, makes the group page use
the run engine everywhere, and adds the run counters to the You tab. **No server
routes and no schema changed** — every route reuses steps 3/4.

### Marathon screen (`views/study-run.ejs`, the same template as Pomodoro)
- No settings gear, no phase name, no session dots, no session label (already
  mode-aware from step 4).
- The big button is **Pause / Resume**. A marathon is created `running`, so there
  is no Ready state.
- The clock is a **stopwatch** drawn from the server time (paused time excluded),
  always `h:mm:ss` even under an hour. The ring makes one full 60-second sweep
  (`elapsed % 60s`) and stays still while paused.
- The work box, "Tasks left" sheet, Task finished, Skip task, Undo toast,
  celebration and Quit confirm are the same as Pomodoro, and are hidden for a
  quick run. Ticking the last unchecked task ends the run with the celebration.
- Fixed on the way: tapping the work box of a **quick marathon** used to open the
  Pomodoro settings sheet. Only a quick Pomodoro opens settings now.

### Wiring the Marathon buttons
- **Study home** quick **Marathon** → `absStartRun({ mode: 'marathon' })`:
  creates a quick marathon (starts at once) and opens `/study/run`.
- **Goal page** sticky **Marathon**: starts on the selected unchecked task.

### Run bar (`views/_layout.ejs`, `views/_layout_close.ejs`, `public/css/app.css`)
- The old mini timer (Pause/Stop + elapsed time, tied to one group) is now a
  **run bar** on every page that uses the layout. It shows
  "Pomodoro · Focus 12:31 left", "Pomodoro · Waiting", "Marathon · 0:42:11" or
  "Marathon · paused", and hides when there is no run. Tapping it (or Enter /
  Space) opens `/study/run`.
- It refetches `GET /api/study/run` on load, on `visibilitychange` (visible), on
  `online`, and every 15 s while visible; the label is redrawn every second from
  the last server time.
- `window.absMiniTimer.refresh()` lets a page update it right after starting or
  stopping; `window.absRunLabel(run, nowMs)` is the shared label helper.

### Group page (`views/group.ejs`, `public/css/app.css`)
- **Start** still works as before: it POSTs `/group/:id/start` (a quick marathon)
  and stays on the page. If a run is already going the server answers 409
  `run_active`, and the page now shows the same **"End it and start this one?"**
  confirm as the Study tab, quits the old run and retries.
- The page also fetches `GET /api/study/run` for the logged-in user, so it can
  tell a `ready` Pomodoro apart from no run.
- While a **Pomodoro is active (any state)** or a **marathon is paused**, the
  Start/Stop button is replaced by a pill ("Pomodoro · Focus 12:31 left",
  "Marathon · paused") that opens the run screen. A running marathon keeps the
  old Start/Stop behaviour.
- **Members list** shows what others see, with the spec's dot colours and never
  a goal or task name:
  - marathon running: green dot, "Studying", running timer (as before);
  - marathon paused: muted dot, "Studying · paused";
  - Pomodoro focus: green dot, "Pomodoro · session x of y", focus countdown;
  - Pomodoro break: amber dot, "Pomodoro · on break", break countdown;
  - Pomodoro paused: muted dot, "Pomodoro · paused";
  - Pomodoro waiting: muted dot, "Pomodoro · waiting";
  - otherwise "last studied X ago" (from the last session's end time).
- Members with any run state (and the running-marathon tint) sort to the top like
  studying members did, and the Nudge button hides for all of them.

### You tab (`views/you.ejs`)
- The **Study** card gained a second stats row fed by `GET /api/study/summary`:
  **Pomodoros this week**, **Tasks done this week**, **Goals finished**. Focus
  today / this week already come from `/api/me/stats`.

### Time accounting (unchanged, re-checked)
- Breaks, paused time and waiting time never open a `sessions` row, so weekly
  totals, leaderboards, history and graphs include only Pomodoro focus time and
  marathon time. A Pomodoro with breaks adds only its focus minutes. This is the
  step 3 engine; no change was needed.

### Tests
- No server routes changed, so no new API tests were added; the existing suites
  still cover the engine and the group delegation
  (`scripts/test-runs.js`, `scripts/test-goals.js`, `scripts/security-test.js`).
- Static checks done here: all seven touched EJS files compile, and every inline
  `<script>` block parses as valid JavaScript.

### How to test by hand
1. Restart the app (your own dev server, or `sudo systemctl restart abs` on the
   box you control). The run bar, group page and You tab are client-side.
2. **Study home**: tap **Marathon** in the quick-start row. The Marathon screen
   opens and the stopwatch counts up as `h:mm:ss`. Pause ("Resume" appears) → the
   time freezes and the ring stands still; Resume continues.
3. On the Marathon screen, tap the box for a **quick** run → nothing opens (no
   settings). Quit → the confirm appears; Quit ends it and shows the summary.
4. **Goal page**: open a goal, select an unchecked task, tap **Marathon** → the
   screen opens on that task. Tap **Task finished** → the next unchecked task
   shows, an Undo toast appears for 5 s, and the stopwatch keeps counting. Tick
   the last task → **Goal complete** with confetti.
5. **Run bar**: start any run, go **Back** to Study (or to Groups / You) → the bar
   sits above the tab bar showing the mode, phase and time. Tap it → back to the
   run screen. When there is no run the bar is gone.
6. **Group page (marathon)**: tap **Start studying** → the timer runs as today and
   the bar shows it. Tap **Start** again (or start a run from Study) → the **"End
   it and start this one?"** dialog appears. **Stop** ends it with no confirm.
7. **Group page (Pomodoro / paused)**: start a Pomodoro from Study, then open a
   group → the Start/Stop button is a pill. Tap it → the run screen. Start a
   Marathon, pause it, open the group → pill says "Marathon · paused".
8. **Two browsers**: while A is in a Pomodoro focus, B's members list shows A with
   a green dot "Pomodoro · session 1 of 4" and the focus countdown. A in a break
   shows amber "Pomodoro · on break"; paused shows muted "Pomodoro · paused";
   waiting shows muted "Pomodoro · waiting". No goal or task names ever appear.
9. **You tab**: finish a Pomodoro and tick a few tasks, then open **You** →
   Pomodoros this week, Tasks done this week and Goals finished are filled in.
10. **Time accounting**: run one full Pomodoro focus + break. This week's total on
    Study should go up by the focus minutes only, not by the break.

## Study step 4 — the Pomodoro screen (2026-12-05)

The run screen at **`/study/run`**, built on the step 3 API. It is a standalone
full-screen page (no tab bar) and is written to be mode-aware, so the marathon
screen in step 5 reuses the same template and JS.

### New page (`views/study-run.ejs`, route in `server/studyPages.js`)
- Top: back arrow (leaves the screen; the run keeps going) and a **Quit** button.
- Work box: goal name (small), current task (large), "N left", and a gear icon.
  A quick run says **"Free study"**. Tapping the box opens the **Tasks left**
  sheet (goal runs); tapping the gear opens settings.
- Big round **Start / Pause / Resume** button with an SVG progress ring
  (`stroke-dasharray` / `stroke-dashoffset`), the time as `m:ss` below, the phase
  name, "Session x of y" dots, and the two **Task finished** / **Skip task**
  buttons (hidden in a quick run).
- Ring colour by phase: focus = accent, short break = green, long break = blue.
- Button states exactly as specified: Ready → Start, Running → Pause,
  Paused → Resume, Waiting → "Start break" / "Start session".

### Clock and connection
- Everything is drawn from `phase_ends_ms - server_now_ms`, corrected for how
  long ago the last server time arrived (`serverNowMs + (Date.now() - receivedAt)`).
  The ring and the time are redrawn every 250 ms.
- When a running phase's end passes, the client refetches (throttled) so the
  server's `waiting` state appears. No WebSocket is required.
- Refetch on `visibilitychange` (visible), on `online`, every 15 s while
  visible, and every 3 s while disconnected.
- On a failed request the buttons are disabled and a **Reconnecting** strip
  shows; the last known end time keeps drawing. Nothing is sent when the page
  closes.
- Screen Wake Lock is requested while a phase is running (feature-detected,
  inside try/catch) and released otherwise. `prefers-reduced-motion` disables
  the ring transition.

### Actions
- Every action sends the run `version`; a **409** makes the client adopt the
  server's run and redraw (so double taps are safe).
- **Task finished**: ticks the task, shows the next unchecked task, the
  countdown keeps running, an **Undo** toast shows for 5 s, and finishing the
  last task ends the run with the goal-complete celebration (confetti).
- **Skip task**: same Undo toast; shows "This is the only task left" when there
  is nothing else to skip.
- **Tasks left sheet**: lists only unchecked tasks in run order; tapping one
  switches the current task, the tick marks it done (current task → the engine's
  task-finished; another task → the checklist API, which reconciles the run).
- **Quit** asks "Quit this session? Time studied so far is kept and finished
  tasks stay finished." then ends the run and shows the summary card (focus
  time, tasks finished). Also shown for quick runs.
- **Settings sheet**: number steppers for focus / short break / long break /
  sessions / sessions before a long break (limits from the server ranges), a
  mute switch, saved with `PUT /api/study/settings`.

### Wiring (`views/_layout_close.ejs`, `views/study-home.ejs`, `views/study-goal.ejs`)
- Shared client helpers in `_layout_close.ejs`: `absConfirm(...)` (a styled
  confirm dialog) and `absStartRun({ mode, goalId, taskId })` — creates the run,
  opens `/study/run`, and when a run is already active asks "End it and start
  this one?" (then quits and retries).
- **Study home**: the quick **Pomodoro** button creates a quick run and opens the
  screen in the Ready state. The **active-run banner** is now filled: it shows
  mode, phase and time left (or marathon elapsed) and opens the screen.
- **Goal page**: the sticky **Pomodoro** button starts on the selected unchecked
  task and opens the screen. The Marathon button is still a stub until step 5.

### API additions (additive)
- The run view now includes `focus_ms` (total focused on the run) and
  `tasks_finished` (tasks ticked since the run started), used by the summary and
  celebration.
- `GET /api/study/run` also returns `last_run` when there is no active run, so
  the screen can show the summary when a run was ended by the background job
  (`sessions_done`, `idle`).

### Tests
- `scripts/test-runs.js` → **38 passed, 0 failed** (2 new: the run view reports
  `focus_ms` / `tasks_finished`; `last_run` after a quit).
- `scripts/security-test.js` → **43 passed, 0 failed** (2 new: the run screen
  loads for the owner and requires login).
- `scripts/test-goals.js` → **31 passed, 0 failed** (unchanged).

### How to test by hand
1. Restart the app: `sudo systemctl restart abs` (or `node server/index.js`).
2. Run `node scripts/test-runs.js`, `node scripts/test-goals.js` and
   `node scripts/security-test.js` — all green.
3. Log in and land on **Study**. Tap **Pomodoro** in the quick-start row: the
   screen opens in **Ready** (full focus time, ring empty, button says Start).
   Tap the gear → change the focus minutes → Save. Tap the big button → the ring
   fills and the time counts down; the tab bar is gone.
4. Tap **Pause** → the time freezes; **Resume** continues. Tap **Quit** → the
   confirmation appears; **Keep going** dismisses it, **Quit** ends the run and
   shows the summary card with focus time and tasks finished. **Back** returns to
   Study; the run keeps going and the banner at the top of Study shows it.
5. Open a goal, tap an unchecked task, then the sticky **Pomodoro** button. On
   the screen tap the box → **Tasks left** lists the unchecked tasks; tap one to
   switch, tap its tick to finish it. Tap **Task finished** → the next task
   shows, an **Undo** toast appears for 5 s, and the countdown keeps running.
   Finish the last task → the **Goal complete** celebration with confetti.
6. Start a second Pomodoro while one is going (from Study home or a goal) → the
   "End it and start this one?" dialog appears.
7. Turn off Wi-Fi / stop the server while the screen is open → the timer keeps
   counting, the buttons disable, and **Reconnecting…** shows; restart and it
   recovers.

## Study step 3 — run engine, settings/summary APIs, group delegation, background job (2026-12-05)

Step 3 of the Study tab: **no screens**. The Pomodoro/marathon state machine, the
time accounting, the settings and summary APIs, the group-page delegation and
the once-a-second background job.

### The engine (new file `server/runEngine.js`)
- All the time logic lives here and every function takes `now` (ms) as an
  argument, so tests can fake the clock. Route handlers stay thin.
- `createRun` (pomodoro or marathon; with a goal + unchecked task of that goal,
  or neither for a quick run), `startRun` (begin / resume / next phase),
  `pauseRun`, `taskFinished`, `skipTask`, `switchTask`, `undo`, `quitRun`.
- `advanceRuns(db, now)` advances every running phase whose `phase_ends_ms` has
  passed and ends runs that hit the idle rule. `reconcileRun` and
  `onGoalRemoved` are hooks for checklist ticks/deletes and goal archive/delete.
- Pomodoro rules exactly as specified: nothing starts by itself; a phase end
  goes to `waiting`; long break after every N-th focus; the last focus ends the
  run with `sessions_done`; skipped tasks come back after the others; task
  finished moves to the next unchecked task; ends on `goal_done`,
  `sessions_done`, `quit`, `idle` or `goal_removed`.
- A marathon has no phases, sessions or settings, starts running the moment it
  is created, and is a stopwatch (counts up). Ticking its last unchecked task
  ends it with `goal_done`.
- A run only ever uses the goal's unchecked tasks, in list order, wrapping.
  Starting on a goal with no unchecked tasks is rejected.
- **Time accounting:** each focus stretch is a `sessions` row with `run_id`,
  `goal_id`, `task_id`, `kind` (`focus`/`marathon`) and `completed` (1 only when
  a Pomodoro focus ran to its natural end). Pause closes the row, resume opens a
  new one. A phase end closes the row at exactly `phase_ends_ms`. A task change
  closes and reopens at the same instant, so there is no gap. Breaks, pauses and
  waiting are never counted.

### Routes (new file `server/studyRuns.js`)
- `GET`/`PUT /api/study/settings` with the defaults and ranges from the spec,
  validated on the server. `GET /api/study/summary` (today, this week,
  Pomodoros completed this week, tasks done this week, goals finished).
- `GET /api/study/run` (current run or `null`, with `server_now_ms` and
  `version`; a goal run includes the unchecked tasks in run order).
- `POST /api/study/run` and `/start`, `/pause`, `/task-finished`, `/skip-task`,
  `/switch-task`, `/undo`, `/quit`. Every action takes the `version` it saw and
  answers **409** when it is stale, so a double tap cannot act twice.
- Rate limits per user on every write, with a tighter one on run start.

### Group page delegation (`server/study.js`)
- `POST /group/:id/start` now creates a **quick marathon run** through the
  engine; if a run is already active it answers **409 `run_active`** so the UI
  can ask "End the current one?". `POST /group/:id/stop` behaves like **Quit**
  (ends at once, no confirmation, keeps the time studied so far and the old
  `endMs` handling). `/heartbeat` is unchanged.
- The group WebSocket `state`/`update` messages now carry `mode`, `run_state`
  (`focus`, `break`, `paused`, `waiting`, `marathon`, `marathon_paused`),
  `session_no`, `sessions_total` and `phase_ends_ms`. **Never goal or task
  names**; only members of the same group get them.
- The user's own WebSocket connections get a `run_update` event (this one may
  include goal/task names).

### Background job
- A job every second runs `advanceRuns(Date.now())` and broadcasts the change.
  A first tick runs at startup, so phases that ended while the server was down
  are advanced then, with their sessions closed at the original end time. Runs
  live only in the database, so they survive a restart.
- There is a clear no-op hook `onPhaseEnd` where Study step 6 will send Web Push
  (`notified_key = run_id:phase_index`). Nothing is sent yet.

### Other changes
- `server/live.js` (new) — the WebSocket fan-out (`broadcast`,
  `broadcastUser`, `broadcastUserRun`) moved out of `study.js` into a shared
  module. Fastify plugins are encapsulated, so decorators added inside
  `study.js` were not visible to sibling plugins; a plain module fixes that.
- `server/studyState.js` — `getMemberState` now includes the run fields above.
- `server/goals.js` — ticking/deleting a task during a run reconciles the run
  (moves to the next unchecked task, or ends with `goal_done`); archiving or
  deleting a goal ends its run with `goal_removed`.
- `server/db.js` — additive migration adds `study_runs.undo_json` (the one-level
  Undo slot) and converts any session left open at upgrade time into a quick
  marathon run, so nothing is lost. Safe to re-run.
- `server/index.js` — registers `studyRuns`.

### Data note
- The spec's `study_runs` column list did not include an Undo slot, so one extra
  nullable column `undo_json TEXT NOT NULL DEFAULT ''` was added. It is
  additive and stores only the last task-finished/skip for the 5-second Undo
  toast. `SECURITY.md` still does not exist; the new routes are covered in
  `scripts/test-runs.js`.

### Tests
- `scripts/test-runs.js` (new) — 37 checks. The first half drives the engine
  directly with a **fake clock** against a throw-away copy of the schema: full
  2-session cycle, long break after N, pause/resume accounting, waiting time not
  counted, partial focus kept on quit, no heartbeat needed, a phase ending while
  "the phone is asleep", end by sessions, end by the last task, skip rotation,
  undo, quick Pomodoro and quick marathon, a goal marathon with task-finished /
  skip / pause / last task, quit leaving tasks untouched, a restarted goal run
  using only unchecked tasks, a task change with no gap, a task ticked from the
  checklist mid-run, the second-run conflict, stale-version 409 and double taps,
  idle end for paused and waiting, a restart mid-run, the group state fields (and
  no names), and another user being unable to touch the run. The second half
  checks the routes, the 409s, cross-user access, the group WebSocket fields and
  the group page's start/stop delegation over HTTP/WS.
- `node scripts/test-goals.js` → **31 passed, 0 failed** (unchanged).
- `node scripts/security-test.js` → **41 passed, 0 failed** (unchanged).

### How to test by hand
1. Restart the app: `sudo systemctl restart abs` (or `node server/index.js`).
2. `node scripts/test-runs.js http://127.0.0.1:3000` → expect `37 passed, 0 failed`.
3. `node scripts/test-goals.js` and `node scripts/security-test.js` → still green.
4. With a session cookie, try the API, e.g.
   - `curl -s localhost:3000/api/study/settings`
   - `curl -s -X PUT localhost:3000/api/study/settings -H 'content-type: application/json' --data '{"focus_min":30}'`
   - `curl -s -X POST localhost:3000/api/study/run -H 'content-type: application/json' --data '{"mode":"marathon"}'`
   - `curl -s localhost:3000/api/study/run` (note `version`), then
     `curl -s -X POST localhost:3000/api/study/run/pause -H 'content-type: application/json' --data '{"version":N}'`.
     Posting the same `version` again answers **409**.
   - `curl -s localhost:3000/api/study/summary`
5. Group page: tap Start on a group page → a quick marathon run starts. Open
   `/api/study/run` and see `mode: "marathon", status: "running"`. Tap Start
   again → 409 `run_active`. Tap Stop → the run ends with `end_reason: "quit"`.
   In a second browser, the group live list shows the runner as "Studying" and
   never shows goal or task names.

## Hotfix — login broken on the public URL (CSRF + Referrer-Policy) (2026-12-05)

**Symptom:** after the server restarted, logging in from a browser at
`https://friday.tailc9d480.ts.net` failed. The browser console also showed a
`/favicon.ico` Cross-Origin-Resource-Policy warning (harmless — see below).

**Root cause:** `@fastify/helmet` was sending `Referrer-Policy: no-referrer`.
Per the Fetch spec, for **native form submissions** (mode `navigate`) a
`no-referrer` policy makes the browser send `Origin: null`. The CSRF origin
check restored in Study step 1 then saw `Origin: null`, which didn't match the
request host, and answered **403** — so every HTML form POST (login, register,
create group, invite accept/decline, settings, ...) was rejected. `fetch()` API
calls were unaffected because `fetch()` uses `mode: cors`, which always sends the
real `Origin` even under `no-referrer` (this is why the JSON API tests passed).

**Fix:** `server/index.js` — helmet `referrerPolicy` is now
`strict-origin-when-cross-origin` (the browser default). Same-origin form POSTs
send the real `Origin`, so the CSRF check passes; cross-origin paths are still
hidden. The CSRF check still rejects `Origin: null` on purpose.

**Tests:** `scripts/security-test.js` gained 2 checks — the page must advertise a
non-`no-referrer` policy, and `Origin: null` must be rejected. Now
**41 passed, 0 failed** (goals suite still 31/0).

**To apply:** restart the app (`sudo systemctl restart abs`). No database or
`.env` change. Installed PWAs don't need reinstalling for this.

**About the favicon warning:** `/favicon.ico` isn't served (the app declares
`/icon.svg`), so it falls through to the 404 page. The CORP warning is noise and
does not affect login.

## Study step 2 — Study tab UI: home, goals list and goal page (2026-12-05)

Step 2 of the Study tab: the centre tab, the landing redirect, the Study home
and the goal page. **No timers yet** — Pomodoro/Marathon buttons and the quick
start row are stubs that show "coming soon". The goals/tasks JSON API from step 1
is reused unchanged.

### Navigation and landing
- `views/_layout.ejs` — the sidebar and bottom tab bar are now **Groups | Study | You**. Study sits in the centre and is always accented (its own `tab-study` / `nav-study` classes, slightly larger icon).
- `/` now redirects logged-in users to `/study` and everyone else to `/login`. The Groups list moved to **`/groups`** so the Groups tab keeps its own URL (`server/index.js`). All "go home" redirects in `server/groups.js`, the back arrows in `views/group.ejs`, and the 404/error "Go" buttons were pointed at `/groups` or `/study`.
- Login and register now land on `/study` (`server/auth.js`).
- `web/dist/site.webmanifest` — `start_url` is now `/study`.

### New files
- `server/goalData.js` — shared goal/task SQL (derived status, `focus_ms`, listing and chip counts). `server/goals.js` (step 1) now imports its `GOAL_COLUMNS` / `TASK_COLUMNS` / `getGoal` from here, so the derivation rules live in one place.
- `server/studyPages.js` — page routes: `GET /study` (goals list) and `GET /study/goal/:id`. Renders EJS only; the JSON API stays in `server/goals.js`.
- `views/study-home.ejs` — Study home (see below).
- `views/study-goal.ejs` — Goal page (see below).
- `public/css/app.css` — new additive classes for the Study UI (quick start, totals strip, filter chips, goal cards, task rows, sticky bar, celebration, confetti, `.input`). Reuses the existing tokens; no new dependency.

### Study home (`GET /study`)
- Quick start row at the very top: two large **Pomodoro** and **Marathon** buttons (stubs).
- Totals strip: **Today** and **This week**, from the sessions table (`studyState` helpers).
- Hidden active-run banner slot (`#run-banner`) for Study step 3.
- Filter chips **All / To start / Ongoing / Finished / Archived** with live counts, server-side via `?status=`.
- Goal cards: title, status chip (grey / amber / green ✓), "x of y tasks", progress bar, and focused time. Finished goals sit last in "All".
- Floating "+" opens the **New goal** bottom sheet: title + a task list (Enter adds another) → `POST /api/goals` → opens the new goal page.
- Empty, loading and error states (create shows "Creating…" and inline errors; empty state per filter).

### Goal page (`GET /study/goal/:id`)
- Header: back arrow, title (tap to rename), "⋯" menu with **Rename / Archive or Unarchive / Delete** (delete has a confirmation).
- Status chip, "x of y tasks" and total focused time; progress bar.
- Checklist: checkbox, task title, per-task focused time, and a "⋯" menu per task (**Edit / Move up / Move down / Delete**).
- Tapping an unchecked task title selects it (accent border). Done tasks are struck through and cannot be selected. The first unchecked task is selected by default.
- Add-task field at the bottom.
- Sticky **Pomodoro | Marathon** bar above the tab bar for the selected task (stubs). When every task is done it says "Goal finished. Add a task to keep going."
- Ticking/unticking updates the status chip and progress **at once** (optimistic, reverted on error). When a tick makes the goal **Finished**, the celebration card with confetti shows once (respects `prefers-reduced-motion`).

### Small fix found on the way
- `server/index.js` — the not-found handler now returns **status 404** (`reply.code(404).view('404')`). It previously rendered the 404 page with status 200, which the new goal-page cross-user check depends on.

### Tests
- `scripts/security-test.js` — home checks use `/groups`, `"/"` redirect is checked, plus 6 new Study checks: study home loads / requires login, goal page loads / requires login, and an outsider gets **404** for another user's goal.
- `node scripts/test-goals.js` → **31 passed, 0 failed** (unchanged).
- `node scripts/security-test.js` → **39 passed, 0 failed** (was 33).

### How to test by hand
1. Run the app: `node server/index.js` (or restart your own dev instance — do not touch the systemd service).
2. Log in. You should land on **Study**, with the bottom bar showing **Groups | Study | You** and Study accented. On a desktop-width window the same three items are in the left sidebar.
3. Type `/` in the address bar → it redirects to `/study`. Tap **Groups** → `/groups` still lists your groups.
4. Study home: check the Pomodoro/Marathon buttons (tap one → "coming soon"), the Today/This week totals, and the filter chips with counts.
5. Tap **+** → New goal. Add a title and a couple of tasks (Enter adds another), then Create. The new goal opens.
6. On the goal page: tap a checkbox → the status chip and progress bar change immediately. Tick the last task → the confetti celebration shows once.
7. Tap an unchecked task title → accent border and the sticky bar shows "Selected: …". Tap a done task title → nothing (cannot select). Use the task "⋯" to edit / move / delete.
8. Tap the goal title to rename; use the goal "⋯" to archive (goal disappears from All, appears under Archived) and unarchive; delete asks for confirmation.
9. Filter chips: All / To start / Ongoing / Finished / Archived each show the right goals and counts.

### Notes
- **Installed PWA apps may need reinstalling** to pick up the new `start_url: /study` (especially on iPhone). A normal browser tab is unaffected.
- `AGENTS.md` asked for every new route in `SECURITY.md`, but no `SECURITY.md` exists in the repo. The routes are covered in `scripts/security-test.js` instead; say the word and I can create `SECURITY.md`.
- `ui_specs.md` still describes a two-tab bar (Groups + You); the three-tab decision is final in `AGENTS.md`, so that line was updated to match.

## Study step 1 — data model + goals/tasks API (2026-12-05)

Step 1 of the Study tab. No UI yet: just the schema and the JSON API for goals and tasks.

### Data model (`server/db.js`)
- New tables: `goals`, `tasks`, `study_settings`, `study_runs` (all `CREATE TABLE IF NOT EXISTS`, so re-running is safe).
- New columns on `sessions` (additive, nullable): `run_id`, `goal_id`, `task_id`, `kind`, `completed`. Added with `ALTER TABLE ... ADD COLUMN` inside `try/catch`, so an existing DB upgrades without data loss.
- New indexes: `goals(user_id)`, `tasks(goal_id, position)`, `sessions(run_id)`, `study_runs(status, phase_ends_ms)`, and the unique partial index `study_runs(user_id) WHERE ended_at IS NULL` (one active run per user).
- Goal status (`to_start` / `ongoing` / `finished`) is **derived from the tasks in SQL and never stored**. `task_count`, `done_count` and `focus_ms` are also computed per request.

### API (`server/goals.js`, new)
- `GET /api/goals?status=all|to_start|ongoing|finished|archived` — `all` means not archived, with finished goals last; `archived` is its own filter.
- `POST /api/goals` — `{ title, tasks? }` (tasks is an optional list of strings, for the "New goal" sheet).
- `GET /api/goals/:id` — goal plus its tasks in position order.
- `PATCH /api/goals/:id` — `{ title? }` and/or `{ archived: true|false }`.
- `DELETE /api/goals/:id` — deletes the goal; its tasks cascade, and its session rows keep their time (`goal_id` becomes NULL).
- `POST /api/goals/:id/tasks`, `PATCH /api/tasks/:id` (`title`, `done`, `move: 'up'|'down'`), `DELETE /api/tasks/:id`.
- `focus_ms` on a goal/task = the clamped sum of its `sessions` rows (open sessions count up to now). Pomodoro focus and marathon time both count.
- Limits enforced server-side: 50 active goals per user, 100 tasks per goal, goal title ≤ 80 chars, task title ≤ 200 chars, empty/whitespace titles rejected.
- Every query is filtered by `req.session.userId`; another user's id returns 404. Writes are rate-limited per user.

### Other
- `server/rateLimit.js` — added a `json` option so API routes answer `429 { ok: false }` instead of the HTML login page.
- `server/index.js` — registers `goals.js`; **restored the CSRF origin/referer hook** that had been accidentally removed in commit `83b1f77` (it now also covers `PATCH`). This is what makes "CSRF rejection" real, and it fixes the CSRF cases in `scripts/security-test.js`.
- `scripts/test-goals.js` (new) — 31 checks: status transitions, reordering, delete cascade, archive/unarchive, limits, `focus_ms`, cross-user 404s, CSRF, auth.

### How to test by hand
1. Restart the app: `sudo systemctl restart abs` (or `node server/index.js`).
2. `node scripts/test-goals.js http://127.0.0.1:3000` — expect `31 passed, 0 failed`.
3. `node scripts/security-test.js http://127.0.0.1:3000` — still `33 passed, 0 failed`.
4. Manual: log in, then with a session cookie use the API, e.g.
   - `curl -s -X POST localhost:3000/api/goals -H 'content-type: application/json' --data '{"title":"My goal","tasks":["a","b"]}'`
   - `curl -s 'localhost:3000/api/goals?status=all'`
   - Tick a task with `PATCH /api/tasks/:id` `{"done":true}` and watch the goal move to `ongoing` / `finished`.
   - `PATCH /api/goals/:id` `{"archived":true}` and check `?status=archived`.

### Note
- The test inserts fake `sessions` rows directly into `data/abs.db` (via `better-sqlite3`) to prove `focus_ms`; there is no session API until Study step 3. It creates its own random test users/goals, so it does not touch real accounts.

## Changes

### Study session lifetime rework

- **Heartbeat-based cleanup removed**: sessions are no longer closed after 3 minutes without a heartbeat. `last_heartbeat_ms` is now only "last seen" info.

- **Max session duration**: `MAX_SESSION_HOURS` env var (default 6). A once-a-minute job closes sessions older than `start_ms + MAX_SESSION_HOURS`, setting `end_ms` to `start_ms + MAX_SESSION_HOURS`.

- **Start closes previous session**: starting a new session now first closes any existing open session (instead of returning 400 "already studying").

- **Stop route accepts `endMs`**: the `POST /group/:id/stop` handler accepts an optional `endMs` body parameter for the "Did you stop earlier?" dialog. Validated: not before `start + 1 min`, not in the future; falls back to `Date.now()`.

- **`GET /api/session/current`**: new endpoint returning `{ session: { start_ms, last_heartbeat_ms } | null, server_now_ms }`.

- **`server_now_ms` in all state messages**: every WebSocket `state`/`update` message and the initial WS handshake include `server_now_ms`. The client computes elapsed time as `(server_now_ms - start_ms) + (Date.now() - received_at)`.

- **`getMemberState` now includes `lastHeartbeatMs`**: the client uses it to show a muted "away" hint when last seen is > 10 min.

- **WebSocket exponential backoff**: reconnection delay starts at 1 s, doubles per attempt, capped at 30 s. Resets to 1 s on successful open.

- **Session/state refetch on visibility**: `visibilitychange` (to visible), `pageshow`, and `online` events trigger a WebSocket reconnect and a call to `GET /api/session/current`. No auto-stop on `pagehide` or `beforeunload`.

- **Screen Wake Lock**: requested via `navigator.wakeLock.request('screen')` inside try/catch when studying, re-requested on visibility visible, released on Stop.

- **Stop dialog for old sessions**: if a session is >= 3 hours old, tapping Stop shows a dialog with a `datetime-local` input. Defaults to now, min = `start + 1 min`, max = now.

- **Mini-timer uses server time**: `absMiniTimer.show()` now accepts `serverNowMs` and `serverNowReceivedAt` to align the mini-timer with server time.

### Modified files
- `server/study.js` — rewritten cleanup, new stop body param, new API, server_now_ms in WS messages
- `server/studyState.js` — `lastHeartbeatMs` added to `getMemberState`
- `views/group.ejs` — all client changes (WS backoff, wake lock, stop dialog, server time calc, refetch on visibility)
- `views/_layout_close.ejs` — mini-timer uses server time when available
- `specs.md` — study timer section updated

### Join-by-code fix, onboarding popups, push notifications for invites/requests

- **POST /join route added**: join form on home now works (was hitting 404 before). Redirects to `/join/:code` logic with success/error view. Push notification sent to all group admins when someone requests to join via code.

- **GET /join/:code** now also sends admin notification.

- **Push on invite**: when admin invites a user by username, the invited user gets a push notification.

- **Push on approve**: when admin approves a join request, the approved user gets notified.

- **Push on accept**: when a user accepts an invite, group admins are notified.

- **`sendPush` decorate**: `push.js` now exposes `fastify.sendPush(userId, title, body, url)` for reuse across the app.

- **Onboarding popups on home page**: after login, two sequential popups appear via a timed dialog:
  1. **Turn on notifications** card — uses same subscribe logic as You tab (SW registration, VAPID key, push subscribe). "Later" dismisses via `sessionStorage` (per-session).
  2. **Link LeetCode** card — "Link" goes to `/you`, "Later" dismisses per session.

### Modified files
- `server/groups.js` — `joinByCode` helper, POST /join, push notifications on invite/join/approve/accept
- `server/push.js` — `sendPush` helper + `fastify.decorate('sendPush', ...)`
- `views/home.ejs` — onboarding dialog HTML + JS popup logic

## Run
`node server/index.js` — listens on `127.0.0.1:3000` (or `$PORT`)

Set these env vars for push notifications:
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
- Push/nudge silently no-ops (no error) when VAPID keys are missing, so the app works without them for testing.

## Changes in UI step 4 (Group page shell and Members tab)

### New files
- `views/group-study.ejs` — placeholder Study tab with link to existing history page
- `views/group-settings.ejs` — extracted admin settings page with name edit, quota, invite username, invite codes with copy button, delete group (confirmation dialog)

### Modified: `views/group.ejs`
- **Top bar**: back arrow, group name, settings gear (admin) or "⋯" menu (member).
- **Timer bar**: Start/Stop buttons in the group header, drives the mini timer bar via `window.absMiniTimer`.
- **Top tabs**: Members (active), Study, Leetwars each with their own URL.
- **Members tab**: avatar (coloured from user id hash), name + Admin badge, live status (populated via WebSocket), time this week, Nudge button (hidden when studying), Remove button (admin only, opens confirmation dialog).
- **Admin sections**: join requests (Approve/Reject), invite by username, invite code list with Copy button, Leave group button.
- **Confirmation dialogs**: Leave group (with cancel), Remove member (with member name).
- **Member leave**: Leave group button (non-admin, opens confirmation dialog).
- Copied the existing WebSocket, heartbeat, nudge, and notification logic unchanged.

### Modified: `server/groups.js`
- Added `GET /group/:id/study` — renders `group-study.ejs` placeholder.
- Added `GET /group/:id/settings` — renders `group-settings.ejs` with invite links and pending invite count.
- Settings POST handler now also updates group name.

## Changes in UI step 5 (Study tab)

### New API: `GET /api/group/:id/study/daily?week=YYYY-MM-DD`
- Returns JSON with `days` (7 entries Mon–Sun, each with `label` and `data` array per member in minutes) and `members` (id, username).
- Sessions are split at IST midnight for per-day accuracy.
- Checks session auth and active membership; 403 if not a member.
- Defaults to current week if `week` param omitted.

### Modified: `server/study.js`
- Added `dailyTotalsForGroup()` helper that computes per-day study minutes for all active members.
- Added the `/api/group/:id/study/daily` route.

### Modified: `server/groups.js`
- `/group/:id/study` route now passes `historyWeeks` (10 past weeks from existing history data) and `allMembers` to the template.

### Rewritten: `views/group-study.ejs`
- **Week picker**: prev/next buttons, current week label with IST note. "Next" is disabled beyond current week.
- **Leaderboard**: rank, coloured initial avatar, name (with "(you)" for self), proportional bar showing share of leader's time, total time in monospace.
- **Comparison line graph**: Chart.js line chart, one line per member, Monday–Sunday. My line is thicker (borderWidth 4 vs 2). Custom legend below the chart; tapping a name toggles that dataset visibility (opacity 0.4 when hidden).
- **Past weeks table**: latest 10 past weeks, server-rendered, newest first. Each column per member, monospace times.
- Each member's colour is deterministic from user id (`hueFromId`, same as avatar hashing).

## Changes in UI step 6 (Leetwars tab)

### New API: `GET /api/group/:id/leetwars/daily?week=YYYY-MM-DD`
- Returns JSON with `days` (7 entries Mon–Sun, each with `label` and `data` array per member: `userId`, `username`, `xp`, `solves`) and `members` (id, username, leetcode_username).
- Computes daily XP from `solved_problems` using the existing XP_MAP (Easy=10, Medium=25, Hard=50).
- Checks session auth and active membership; 403 if not a member.
- Defaults to current week if `week` param omitted.

### Modified: `server/leetwars.js`
- Added `getDailyLeetwars()` helper that computes per-day XP and solve count per member for Mon–Sun.
- Added the `/api/group/:id/leetwars/daily` route.

### Rewritten: `views/leetwars.ejs`
- **Week picker**: prev/next buttons, current week label with IST note. "Next" disabled beyond current week.
- **LeetCode link/unlink**: card at top to link, change, or unlink your LeetCode username.
- **Quota card**: "You: X of Y problems this week" with a progress bar (green when complete).
- **XP Leaderboard**: rank, coloured avatar, name with "(you)" self-label, "unlinked" badge for users without LC, proportional XP bar, XP count and solve count.
- **Comparison line graph**: Chart.js line chart, daily XP per member Mon–Sun. My line thicker (borderWidth 4 vs 2). Custom legend toggles visibility.
- **Behind on quota**: list with avatar, name, owed count, "not linked" label for non-LC users, nudge button.
- **Recent solves feed**: latest 20 solves across all members, showing who solved what, difficulty chip, time ago.

## Changes in UI step 3 (You tab)

### New file: `server/stats.js`
- `GET /api/me/stats` — returns JSON with today's total, this week total, streak (consecutive days with study), best week, last 8 weeks (bar chart data), last 7 days (study per day), and LeetCode stats (by-difficulty counts, XP this week, last 5 solves, 7-day solve chart). Session-auth required; returns 401 if unauthenticated.

### New file: `views/change-password.ejs`
- Form with current + new password fields, error/success states.

### New file: `public/vendor/chart.umd.min.js`
- Chart.js 4.4.8 downloaded and served locally (no CDN).

### Modified: `server/index.js`
- Registers `stats.js` plugin.
- `/you` route now renders with `username`, `membershipCount`, `hasLeetcode`, `leetcodeUsername`.
- Added `GET /change-password` and `POST /change-password` routes — validates current password, updates to new password.

### New/modified: `views/you.ejs`
- **Header**: coloured initials avatar (from user id), username, "Member of N groups".
- **Study section**: Today, This week, Streak, Best week — populated via fetch to `/api/me/stats`. Bar charts for last 8 weeks and last 7 days using Chart.js.
- **LeetCode section**: Link form (not linked) or username with Change/Unlink, by-difficulty chips, XP this week, 7-day solves chart, last 5 solves.
- **Settings list**: Notification status with subscribe button, Install app button (beforeinstallprompt + iOS fallback), Change password link, Log out button.

## Changes in UI step 2 (Groups tab / home)

### Modified: `server/index.js`
- Home route now enriches each group with `memberCount` (active members), `studyingNow` (members with an open session), and `myWeekMs` (current user's study time this week) via `studyState` helpers.
- Pending invites now include the inviting admin's username (`invited_by`).

### Modified: `views/home.ejs`
- Group cards show: name, member count (x/15), "N studying now" in green, and my time this week (mono font).
- Pending invite cards show: group name, "Invited by <username>", Accept / Decline buttons.
- "Requested" section still shows groups awaiting admin approval.
- Empty state appears only when no groups, no invites, and no requests exist.
- "Join with code" button in the top bar opens a bottom sheet.
- FAB opens the create-group bottom sheet (name + weekly quota).
- Removed the old list-row group list and the old inline JS that appended a Join button.

## Changes in UI step 1 (foundation)

### New files
- `public/css/tokens.css` — CSS custom properties for the design system (dark default, light via `prefers-color-scheme`). Covers colours, spacing, radii, font sizes, shadows, safe-area insets, sidebar/tab-bar dimensions.
- `public/css/app.css` — shared component classes: `.card`, `.btn` (primary/secondary/danger/ghost), `.chip`, `.list-row`, `.avatar` (with colour-from-id support), `.dialog-overlay`/`.dialog-content` (bottom sheet + centred dialog), `.fab`, `.progress-bar`, `.empty-state`, `.toast`, and the layout shell (`.app-shell`, `.tab-bar`, `.sidebar`, `.mini-timer`).
- `views/_layout.ejs` — shared EJS layout partial with:
  - Left sidebar on screens ≥900px (Groups + You links)
  - Bottom tab bar on mobile (Groups + You with badge)
  - Mini timer bar (hidden by default, activated via `window.absMiniTimer.show()`)
  - `_layout_close.ejs` — closes the shell, includes the mini timer JS that exposes `absMiniTimer` globally
- `views/you.ejs` — placeholder for the You tab (step 2+)

### Modified files
- `server/index.js` — serves `public/` alongside `web/dist/` via `@fastify/static` with multiple root directories; added `GET /you` route
- `server/groups.js` — passes `pendingInviteCount` to group templates for the badge
- `server/history.js` — passes `pendingInviteCount` to history template
- `server/leetwars.js` — passes `pendingInviteCount` to leetwars templates
- `views/login.ejs` — uses `_layout` + `_layout_close`, redesigned as centred card with styled inputs
- `views/register.ejs` — same treatment as login
- `views/home.ejs` — uses layout, redesigned with list rows, FAB for create group, bottom sheets for create/join, badge on tab, styled user area
- `views/group.ejs` — uses layout, redesigned with avatar circles (colour from user id hash), member rows, card-based invites/settings, styled timer/notif bar, top tabs
- `views/history.ejs` — uses layout, redesigned with card table, styled pagination
- `views/leetwars.ejs` — uses layout, redesigned with cards, styled table, inline chips
- `views/create-group.ejs` — uses layout, centred card
- `views/join.ejs` — uses layout, centred success card

### How the new layout works
- Every page inherits `<link>` to tokens.css + app.css via `_layout.ejs`
- The bottom tab bar has two items: Groups (link to `/`) and You (link to `/you`)
- A "mini timer bar" is hidden in the DOM and shown by calling `window.absMiniTimer.show(startMs, groupId)` when the user starts studying on the group page
- Desktop (≥900px): sidebar replaces tab bar, content gets `margin-left: var(--sidebar-width)`
- The badge on Groups tab shows pending invite count (passed as `pendingInviteCount` to each view)

## Changes in UI step 8 (Polish)

### 404 and error pages
- **New file: `views/404.ejs`** — styled error page with "Page not found" message and "Go home" button
- **New file: `views/error.ejs`** — generic error page with dynamic message (exposed in dev, hidden in production)
- **Modified: `server/index.js`** — added `setNotFoundHandler` (renders 404 view) and `setErrorHandler` (renders error view)

### Reconnecting strip
- **Modified: `views/group.ejs`** — WebSocket `connect()` now shows a "Reconnecting…" warning strip (`.reconnecting`) when the connection drops, hides it on `onopen`. Strip is inserted above `.app-main` on first disconnect.

### Loading / empty / error states
- **Modified: `views/group-study.ejs`** — fetch to `/api/group/:id/study/daily` now shows "Failed to load. Retry" and destroys the chart on failure
- **Modified: `views/leetwars.ejs`** — same error treatment for the chart fetch; chart legend area shows retry link on failure
- **Modified: `views/you.ejs`** — stats fetch `.catch()` now sets all stat values to "Error" on API failure

### Phone-width fixes (360px/390px)
- **Modified: `public/css/app.css`**
  - Added `@media (max-width: 400px)` — stat grid collapses to 2 columns, toast/dialog padding reduced, mini timer font smaller
  - Added `.btn-back` — 44×44px tap target for back-arrow links
  - Added `.header-bar`, `.header-actions` — prevent header button wrapping, allow title truncation
  - Added `.you-stats-grid` — used by CSS override at small widths
- **Modified all headers** in `group.ejs`, `group-study.ejs`, `leetwars.ejs`, `history.ejs`, `group-settings.ejs`, `change-password.ejs` — use `.header-bar`, `.btn-back`, truncating title

### Install prompt "shown once"
- **Modified: `views/you.ejs`** — install button visibility now respects `localStorage.getItem('abs-install-shown')`; sets it to `'1'` after first prompt/dismiss

### What was not fixed (intentional)
- Notification permission prompt is **not auto-shown** on first visit — it remains accessible only from the You tab's Settings list, which is the designed flow
- No toast/notification when a nudge fails — nudge already shows inline text feedback on the button
- No animated loading spinners — placeholder "Loading…" text is used everywhere per existing pattern
- No CSP/helmet headers — unchanged from Known problems
- The mini-timer pause/stop buttons at mobile widths are 30px high (`.mini-timer-actions .btn`) — they are `btn-sm` with 30px min-height, which is below 44px. Fix would require restructuring the mini-timer layout; marked as known problem

## systemd service

Service file at `/etc/systemd/system/abs.service`. Commands to install/enable/check:

```bash
sudo mv /tmp/abs.service /etc/systemd/system/abs.service       # install (needs sudo)
sudo systemctl daemon-reload                                    # reload after install
sudo systemctl enable abs                                       # enable on boot
sudo systemctl start abs                                        # start now
sudo systemctl status abs                                       # check status
sudo journalctl -u abs -f                                       # follow logs
```

## Changes in UI step 7 (Desktop layout)

### Modified: `public/css/app.css`
- Added desktop (≥900px) layout overrides:
  - `group-cards` — 2-column grid for group cards on the home page
  - `study-split` — flex row for leaderboard (fixed 320px) + comparison chart (flexible) side by side
  - `you-split` — flex row for Study and LeetCode sections side by side
  - FAB hidden, "New group" button shown in the top bar
  - Centered dialogs on all screens (`.dialog-overlay` already had `align-items: center` at ≥900px)
  - Hover and focus-visible outlines on all interactive elements
- Added tablet (600–899px) media query: `group-cards` becomes a 2-column grid (keeping mobile layout otherwise)

### Modified: `views/home.ejs`
- Wrapped group card container in `.group-cards` for grid layout
- Added `desktop-new-btn` — "New group" button in the top bar (hidden on mobile via CSS)
- Added `mobile-join-row` class on "Join with code" button (hidden on desktop via CSS)
- Added JS click handler for the desktop "New group" button

### Modified: `views/group-study.ejs`
- Wrapped leaderboard + chart cards in `.study-split` div for side-by-side layout ≥900px

### Modified: `views/leetwars.ejs`
- Wrapped leaderboard + chart cards in `.study-split` div for side-by-side layout ≥900px

### Modified: `views/you.ejs`
- Wrapped Study and LeetCode sections in `.you-split` div for side-by-side layout ≥900px

## How to verify at three window widths

| Width range | Expected layout |
|---|---|
| **≥900px** (desktop) | Left sidebar visible, content centred (max 1100px). Home: 2-column group card grid, "Join with code" hidden, FAB hidden, "New group" button in top bar. Study/Leetwars: leaderboard on left, chart on right. You tab: Study and LeetCode side by side. Dialogs centred. |
| **600–899px** (tablet) | Bottom tab bar, mobile layout. Home: 2-column group card grid. Study/Leetwars: leaderboard above chart (stacked). You tab: sections stacked. Dialogs bottom sheets. |
| **<600px** (phone) | Bottom tab bar, single-column cards, bottom sheets, everything stacked. |

1. Run the app with `node server/index.js`
2. Open browser dev tools and toggle device toolbar (or resize the window)
3. At each width band, check the layout matches above

## Security changes applied (2026-11-17)
- CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy via `@fastify/helmet`
- Cache-Control: no-store on HTML pages
- Origin header check on POST/PUT/DELETE (CSRF defense)
- Session ID regenerated on login/register
- Login timing oracle fixed (always runs argon2)
- Push subscription endpoints validated against known push service hostnames (SSRF fix)
- LeetCode username validated with regex before API call
- Invite codes now 64 bits (was 32 bits)
- Rate limiter on invite-by-username (prevents enumeration)
- VAPID keys removed from start.sh
- Group page member data served via `data-*` attribute instead of raw `<%-`
- Server listens on 127.0.0.1:3000 (was 0.0.0.0:3000)

## Push diagnostics added (2026-11-17)

### Server diagnostics (`server/push.js`)
- **Startup logging**: logs whether VAPID keys are present, first 6 chars of public key, whether `VAPID_SUBJECT` starts with `mailto:` or `https://`. Never logs the private key.
- **`POST /api/push/test`** (logged-in only, rate-limited 5/min): sends `"abs test"` to every saved subscription of the caller. Returns JSON with one entry per subscription: `id`, `host` (hostname only), `status` (HTTP status from push service), `error` (body if any). Deletes subscription on 404/410.
- **Nudge logging**: logs one line per nudge: sender id, target id, number of target's subscriptions, status code for each send. If target has zero subscriptions: logs a warning and returns `{ ok: true, noPush: true, targetName: "..." }` so the UI shows `"<name> hasn't turned on notifications"` instead of "Nudged!".

### Client diagnostics
- **`/push-debug` page** (logged-in only): shows live:
  - `Notification.permission`
  - Whether the app is installed (`display-mode: standalone`)
  - Service worker state: registered, scope, active/waiting, script URL
  - Push subscription status: whether `pushManager.getSubscription()` returns one, its endpoint host
  - Whether the server has this endpoint saved for the current user (via `GET /push/subscriptions-for-user`)
  - First 6 characters of the VAPID public key
  - Buttons: "Turn on notifications", "Re-subscribe" (unsubscribe → subscribe → save), "Send test notification to me" (calls `/api/push/test` and shows results inline)
- **Service worker** (`web/dist/sw.js`): push handler always calls `showNotification` inside `event.waitUntil` with generic title/body if payload is missing or unparseable; `notificationclick` handler focuses open window or opens `/`; `skipWaiting()` and `clients.claim()`; version string `sw-v2`. Served with `Cache-Control: no-cache`.
- **Subscription hygiene** in `views/you.ejs`: subscribe when permission is granted; `pushsubscriptionchange` listener re-subscribes and saves the new endpoint; logout handler deletes the device's subscription before navigating.

### How to use the debug page
1. Navigate to `/push-debug` while logged in.
2. Read the diagnostics panel top-to-bottom:
   - **Notification.permission**: `granted` = browser allows notifications; `denied` = blocked by user (must unblock in browser settings); `default` = never asked.
   - **Installed**: `true` if the page is running as a standalone PWA (added to Home Screen). Notifications may not work in a browser tab on iOS — must be installed.
   - **SW registered**: `yes` means the service worker is installed. If `no`, the SW failed to register (check console, HTTPS, or path).
   - **SW scope**: should be `/` for the SW to control the whole app.
   - **SW state**: `active` means it's running. `waiting` means a newer version is ready but the old one is still in control (close all tabs).
   - **SW version**: shows the script URL; check for `sw-v2` in the response body.
   - **Push subscription**: `yes` with an endpoint host means the browser has a valid push subscription. `none` means no subscription — click "Turn on notifications".
   - **Endpoint host**: the push service (e.g. `fcm.googleapis.com`). If unexpected, something is wrong.
   - **Saved on server**: `yes` with count means the server has this device's subscription on record. `no` means the subscription isn't saved — click "Re-subscribe".
   - **VAPID public key**: first 6 chars tell you which key the page is using; must match the server's env var.
3. If "Saved on server" shows `no` but the browser has a subscription, click **"Re-subscribe"** — it unsubscribes, subscribes fresh, and saves to the server.
4. Click **"Send test notification to me"** to fire a test push. The results table shows each subscription's id, host, status code, and error. Status 201 = delivered to the push service. 404/410 = stale subscription (auto-deleted). Other codes = push service rejected it (check VAPID keys, endpoint validity).
5. If no notification arrives after a 201, check: device notifications are enabled in the OS, the browser has notification permission, and the PWA is installed (not just a browser tab on iOS).

## How to test by hand

1. **Start a session**: open a group page, tap "Start studying". Verify the timer counts up and `GET /api/session/current` returns `{ session: { start_ms, last_heartbeat_ms }, server_now_ms }`.

2. **Stop a session (< 3h)**: tap "Stop" within 3 hours of starting. Verify the timer stops and the session state returns to "Not studying". Check `GET /api/session/current` returns `{ session: null, server_now_ms }`.

3. **Stop dialog (> 3h)**: set `MAX_SESSION_HOURS=0.1` in `.env`, restart, start a session, wait 6+ minutes (10% of 1h = 6 min), tap Stop. Verify the "Did you stop earlier?" dialog appears with a time picker. Pick a time 2 minutes ago, confirm. Verify the session closes with that end time.

4. **Start closes previous**: while studying in group A, tap Start on group B. Verify the previous session is closed (end_ms set to now) and a new session starts.

5. **Max-duration cleanup**: set `MAX_SESSION_HOURS=0.001` (~3.6 seconds) in `.env`, start a session, wait 5 seconds. Verify the session is auto-closed at `start_ms + 3.6 s` and the timer stops.

6. **WebSocket disconnect**: start studying, kill the server (`Ctrl+C`), wait for "Reconnecting…" to show, restart the server. Verify the WebSocket reconnects within 30 s (exponential backoff 1 s → 2 s → 4 s → … → 30 s), and the timer continues counting from the server time.

7. **Tab hidden then visible**: start studying, switch to another tab for 10+ seconds, come back. Verify the timer is correct (no jump from local clock drift) and the WebSocket reconnected.

8. **Away hint**: start studying, stop the heartbeat (block `/group/:id/heartbeat` in dev tools or kill the network). After 10+ minutes, verify the member's status shows "Studying · away" in muted color.

9. **Screen Wake Lock**: on a device that supports it (Chrome desktop/mobile), start studying, verify the screen does not turn off. Tap Stop, verify the lock is released.

10. **`server_now_ms` accuracy**: open the WebSocket in browser dev tools Network tab. Verify every WS message contains `server_now_ms`. Compare local `Date.now()` vs `server_now_ms` — they should be close.

### Known problems (unchanged)
- Session cookie invalidated on server restart (dev secret changes). Set `SESSION_SECRET` env var.
- Invite link code is shown but not yet copy-to-clipboard friendly on mobile.
- Pause and stop are the same server-side action (both close the session); "resume" calls start.
- Rate limiter resets on server restart (in-memory, not shared across processes).
- Mini-timer Pause/Stop buttons on mobile are 30px tall (below 44px tap target). Fixing requires restructuring the mini-timer bar layout.
