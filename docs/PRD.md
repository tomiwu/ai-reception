# PRD: ai-reception

Status: accepted for the demo (2026-11-29). Changed 2026-11-29: software detection with LLM labels (ADR 0003). Changed 2026-11-29 21:33: Windows bar app in Rust and alert feedback (ADR 0004, R21–R27). Owner: Tomasz Wu. Owner bot: Recepcja Detektor (Grok Bot).
Language: English, ASD-STE100 Simplified Technical English.

## 1. Problem

A guest comes to the reception desk of a small hotel. Sometimes no staff member is at the desk. The guest waits, and nobody knows about it.

## 2. Goal (demo)

A small service sends a Telegram message to the owner when a person waits in the guest zone in front of the desk for 10 seconds or more. The service uses the IP camera that is already at the reception. The camera has no person detection (ADR 0003). Thus the service takes still frames from the NVR, cuts them into zones, and a cheap vision LLM labels each zone. The service counts time and sends messages. It keeps the labelled crops as a training set for a small local model later.

## 3. Users

- **Owner** (Tomasz): gets the Telegram message and taps "I am coming". For the demo, he is the only receiver.
- **Staff** (later): a Telegram group for reception staff.
- **Bar staff**: a staff member at the bar. The bar app on the bar PC shows the alert, the camera view and plays a beep. They press "I am coming", "Not important" or "False alert" (R21–R25).

## 4. Scope

### 4.1 In scope (demo)

| ID | Requirement |
|---|---|
| R1 | Take one still frame (JPEG) from the NVR channel of the reception camera every `FRAME_SECONDS` (default 2) with the Dahua `snapshot.cgi` and HTTP Digest authentication. A failed frame is logged and retried with backoff. It never stops the service. The frame source is behind a `FrameSource` interface. |
| R2 | Cut one crop for each zone from the frame. A zone is a rectangle or a polygon in relative coordinates (0 to 1), from the settings. |
| R3 | Label the zone crops with a vision LLM behind a `Labeler` interface. First implementation: Google Gemini, model from a setting (default `gemini-flash-lite-latest`), JSON response with a schema. The label of a zone is the number of persons and a confidence. A bad or missing response is a typed error. The service then keeps the last labels. |
| R4 | Cost guard: when a zone crop did not change since its last label (difference below `MOTION_THRESHOLD`), the service keeps the last label and makes no LLM call. A label older than `MAX_LABEL_AGE_SECONDS` is made again. At most `LLM_MAX_CALLS_PER_MINUTE` calls. |
| R5 | The wait starts when the guest zone stays occupied (R14) for `WAIT_SECONDS` (default 10). R17 adds the staff zone rule. A visit ends when the guest zone is empty for `EMPTY_SECONDS` (default 15). A new occupancy inside this time continues the same visit. |
| R6 | One Telegram message when the wait starts. Then one reminder every `REMINDER_SECONDS` (default 60) while the visit continues, maximum `MAX_REMINDERS` (default 5). |
| R7 | The message has an inline button "I am coming". A tap stops the reminders and edits the message (for example "Coming: Tomasz, 12:03:15"). The service reads taps with Telegram `getUpdates` long polling. No public webhook is needed. |
| R8 | When the visit ends, the service edits the message to "Guest left" (or "Served") and stops reminders. |
| R9 | Only the configured chat id gets messages. Taps from other chats are ignored. |
| R10 | All settings come from environment variables with the prefix `AI_RECEPTION_`. A local `.env` file is optional. The service validates the settings at start and stops with a clear error when a setting is bad. |
| R11 | The service runs in a Docker container (Docker image plus `compose.yaml`) in a small LXC or VM on the hotel Proxmox host. |
| R12 | Images stay on the deploy host: only the label store (R18) writes them, to `AI_RECEPTION_DATA_DIR` (outside the repo). The only image that leaves the host is the zone crop sent to the LLM. The service logs no secrets and no image data. |
| R13 | A probe command (`npm run probe`) takes one frame, writes the frame and the zone crops to a local folder, and (with `--label`) prints the labels of one LLM call. It sends no Telegram messages. It helps to set the zones. |
| R14 | Two zones: a guest zone (in front of the desk) and a staff zone (behind the desk). The zone shapes are settings (R2). A zone is occupied when its label has one or more persons for `OCCUPIED_FRAMES` frames in a row (default 2), and empty after `EMPTY_FRAMES` frames in a row with no person (default 2). |
| R15 | `ReceptionState` comes only from zone occupancy: `EMPTY` (nobody), `STAFF_ONLY` (only staff zone occupied), `GUEST_WAITING` (guest zone occupied, staff zone empty), `SERVING` (both zones occupied). |
| R16 | A dashboard web page, served by the service on the hotel LAN (default port 8080, setting `AI_RECEPTION_HTTP_PORT`). It shows the live `ReceptionState`, the current wait time of the guest, and the last 50 events (time, zone, change). It updates live with Server-Sent Events (`/events`). JSON endpoint `/api/state`. Health endpoint `/healthz`. No login for the demo (LAN only). |
| R17 | When the state is `SERVING`, the visit is "being served": reminders stop, and the message is edited to "Serving". The Telegram alert (R6) is sent only for `GUEST_WAITING` that lasts `WAIT_SECONDS`. |
| R18 | Label store: for every frame, the service writes the full frame, each zone crop (JPEG) and one JSON line (time, zones, persons, confidence, model, reused or not) to `AI_RECEPTION_DATA_DIR`. Retention: crops and labels after `LABEL_STORE_DAYS` (default 30), frames after `FRAME_STORE_DAYS` (default 7), oldest data first when the folder is larger than `DATA_MAX_GB`. A setting can keep only labelled frames or switch the store off. A write error is logged and does not stop the service. |
| R19 | Human review in Telegram: the service sends some frames or crops (low confidence first, then a small sample; at most `REVIEW_MAX_PER_HOUR`) with the LLM label and the buttons "Correct" / "Wrong". On "Wrong", Tomasz picks the right label. The wait alert also has "Correct alert" / "False alert". The answers are human labels in the label store. A human label overrides the LLM label. |
| R20 | Data set tools: export a train / val / test split (by time blocks) with a manifest, and an evaluation script that compares a local model with the human labels (ground truth) and the LLM labels. |
| R21 | Client API on the dashboard port for the bar app (`docs/client-api.md`): `GET /api/v1/events` (SSE: `state`, `alert`, `alert-end`), `GET /api/v1/snapshot.jpg` (latest frame from memory), `POST /api/v1/alerts/{alertId}/feedback`. A bearer token (`AI_RECEPTION_CLIENT_TOKEN`) protects all of it. Without the token setting, the API is off. |
| R22 | Bar app (Windows, Rust, ADR 0004): starts with Windows (current user), runs in the tray, keeps one SSE connection to the service and reconnects with backoff (1 s to 30 s). A service restart does not lose a current alert (first `state` event). The tray icon shows the connection status. |
| R23 | Bar app alert window: on `alert`, the window opens, comes to the front and stays always-on-top while it alerts. It shows the latest frame (new frame every `snapshotSeconds`, default 1.5 s), the wait time and the buttons "I am coming", "Not important", "False alert". A loud beep plays every 2 s until a button press or `alert-end`. Volume and beep interval come from the app config. |
| R24 | Explicit feedback: each button press (bar app or Telegram) is one feedback record in the label store: `{ alertId, frameIds, action, source: "human_explicit", channel: "bar_app" \| "telegram", by, at }`. "I am coming" (from any channel) stops the reminders and edits the Telegram message. "False alert" also writes the human label `guest: 0` for the alert frames. |
| R25 | Implicit feedback: a pure outcome rule after each alert. When the staff zone gets occupied (or the state is `SERVING`) within `OUTCOME_WINDOW_SECONDS` (default 300) after the alert: outcome `useful` and a weak label `guest: 1` (`source: "human_implicit"`) for the alert frames. When the guest zone gets empty with no staff in that time: outcome `missed` (no zone label). The time from the alert to the staff arrival is stored. |
| R26 | Label sources: every label in the label store and in the data set export has `source`: `human_explicit` \| `human_implicit` \| `llm`. Order for the merged label: `human_explicit` over `human_implicit` over `llm`. The evaluation uses only `human_explicit` as ground truth by default. |
| R27 | The bar app installer: an NSIS installer for the current user (no admin rights), with a Start menu entry and the autostart. CI builds it on `windows-latest` and keeps it as an artifact. |

### 4.2 Out of scope (demo)

- A Scrypted plugin (see ADR 0001).
- A person detector and tracker on the RTSP stream. The demo uses still frames (ADR 0003).
- The local classifier (L2). The demo uses only the LLM.
- Staff vs guest classification by appearance. The demo uses zones only (guest zone and staff zone).
- Quiet hours. The service is active 24 hours.
- Privacy controls (GDPR, DPIA, signs). This is a demo for the owner only. Zone crops go to the Gemini API and to the local label store (R12, R18).
- A bell or chime output.
- A bar app for macOS or Linux, and a mobile app. The bar app is for Windows only (ADR 0004).
- Kubernetes.

### 4.3 Later (issues with priority low)

- L1 (now in scope as R14–R17, after the first Telegram demo): staff zone, `ReceptionState`, dashboard.
- L2 Local classifier: fine-tune a small image model for each zone (for example MobileNetV3, EfficientNet-Lite or YOLO-cls nano), export to ONNX, run on the CPU. Trained on the label store (R18) with human labels (R19). The LLM labels only the frames with a low confidence of the classifier. Frames where the classifier and the LLM do not agree go first to the review (active learning). Then the activity of each person: `waiting`, `being_served`, `passing`.
- L3 Optional snapshot in the Telegram message (off by default; owner OK needed).
- L4 Bell or chime output.
- L5 Other frame sources: an RTSP frame reader (Scrypted rebroadcast or the NVR). The NVR `VideoMotion` event as a hint for the motion gate.
- L6 Staff Telegram group.
- L7 A dashboard review page for stored frames and labels (after the Telegram review).
- L8 Live video stream in the bar app (now: the latest frame every 1.5 s).
- L9 Learn from the bar app feedback: use the explicit and implicit feedback in the data set and to tune `WAIT_SECONDS` and the alert rule.

## 5. Decisions (veto allowed)

| # | Question | Decision | Reason |
|---|---|---|---|
| D1 | Hardware or software? | Software only. Use the existing reception camera. | Tomasz: the camera already exists. |
| D2 | Where is detection done? | In software on our side (ADR 0003, supersedes ADR 0002). Still frames from the NVR, zone crops, labels from a cheap vision LLM. Later a local classifier (L2). | The reception camera is a Lite model with plain motion detection only (issue #19). Tomasz, 2026-11-29 19:50. |
| D3 | Scrypted plugin or own service? | Own service (ADR 0001). | Scrypted does not forward Dahua stay events. Own service is easy to test in CI. |
| D4 | Detection design | Interfaces: `FrameSource` (first: Dahua `snapshot.cgi`), `Labeler` (first: Gemini). Pure core: zone crop geometry, motion gate, rate limit, occupancy, `ReceptionState`, visit machine. | A new frame source or a local classifier plugs in without a change to the visit logic. |
| D5 | Wait rule | Person in guest zone for 10 s or more (setting). Visit ends after the zone is empty for 15 s (setting). | Grill answer Q2/Q6. |
| D6 | Staff vs guest | Zones only: guest zone and staff zone (R14). The LLM counts persons in each zone. Activity of each person is later (L2). | Simple first. |
| D7 | Notification | Telegram Bot API, only to Tomasz's chat id. New bot from BotFather (not the family automations bot). | Telegram allows one `getUpdates` reader per bot. |
| D8 | Repeat rule | One message at wait start. Reminder every 60 s while waiting, maximum 5. "I am coming" stops reminders. | Grill answer R6. |
| D9 | Quiet hours | None. Active 24 hours. | Tomasz: no quiet hours. |
| D10 | Privacy | Not covered for the demo. Zone crops go to the Gemini API. The label store keeps frames and crops on the deploy host only. Review photos go to Tomasz's Telegram chat only. The bar app shows the latest frame on the bar PC (LAN, in memory only; ADR 0004). Snapshot in the Telegram message is off by default (later issue). | Tomasz: demo only, privacy later. |
| D11 | Where it runs | A new small container on the hotel Proxmox host. Docker image plus compose. Kubernetes is optional and later. | Grill answer R3. |
| D12 (PS1) | Repository name | `tomiwu/ai-reception` | Tomasz: "AI reception", the project can grow. |
| D13 (PS2) | Visibility | Public, MIT licence. No IP addresses, passwords, names or hotel data in the repo. Real values go in a local `.env` file only. | Tomasz: "it can be public". |
| D14 (PS3) | GitHub token | Fine-grained PAT for this repo only (Contents, Issues, Pull requests, Workflows, Administration: read/write). On the box only, in `.sandcastle/.env` (gitignored). | Blueprint default. |
| D15 (PS4) | Other secrets | `AI_RECEPTION_TELEGRAM_BOT_TOKEN`, `AI_RECEPTION_TELEGRAM_CHAT_ID`, `AI_RECEPTION_DAHUA_URL`, `AI_RECEPTION_DAHUA_USER`, `AI_RECEPTION_DAHUA_PASSWORD`, `AI_RECEPTION_GEMINI_API_KEY`. Only on the deploy host. CI does not need them. Loop webhook: `LOOP_WEBHOOK_URL`, `LOOP_WEBHOOK_KEY` in a file outside the repo. | Package prefix rule (A3.4). |
| D16 (PS5) | Stack | Node 24 LTS, TypeScript 7.0.2 (fallback 5.9.3 if a tool fails), Effect 4.1.7 (`effect`, `@effect/platform-node`, `@effect/vitest`), Vitest 5.1.2 with `@vitest/coverage-v8` 5.1.2, Biome 2.6.9. ES modules. | Tomasz: TypeScript with Effect. |
| D17 (PS6) | Required CI jobs | GitHub Actions: `format`, `lint`, `typecheck`, `test` (with coverage thresholds), `build`. No "skip if missing" steps. Public repo: Actions minutes are free. | Blueprint A3.2. |
| D18 | Merge rule | One branch and one PR per issue. Squash merge only when ALL checks pass. The loop never merges: it labels a green PR `ready-for-merge` and stops on that issue. Tomasz gives the OK and merges. | Tomasz's code rules. |
| D19 | Coding agent | Sandcastle loop on the box (Podman). The local Cursor CLI (`agent`) with the Composer model (`composer-2.5`, newest Composer on 2026-11-29) writes the code (implementer, fixer, merge resolver). Independent review with a different model: Claude Code (Opus). If Claude is at its limit, the review uses the Cursor CLI with `grok-4.7-high`, then `cursor-grok-4.6-high` (not Composer; the Cursor plan does not include Claude or GPT models, checked 2026-11-29). Fixer: up to 3 tries. Never Cursor cloud agents. | Tomasz, 2026-11-29 18:54. |
| D20 | Branch protection | On `main`: required checks `format`, `lint`, `typecheck`, `test`, `build` (strict), no force push, no deletion, linear history, squash merge only, admins included. | Blueprint A3.3. |
| D21 | Dashboard and reception state | `ReceptionState` = `EMPTY` \| `STAFF_ONLY` \| `GUEST_WAITING` \| `SERVING`, computed from zone occupancy (pure function). The service serves a dashboard page on the LAN with live state (SSE), wait time and recent events. Plain HTML, CSS and a small script from the service; no front-end framework. | Tomasz, 2026-11-29 18:54. |
| D22 | Order of work | First goal: the Telegram demo alert. Path: frame source, zone crops, Gemini labeler, motion gate and rate limit, occupancy, visit machine, Telegram, main wiring, Docker (issues with `priority: high`). After that: label store and Telegram review (also `priority: high`), then data set tools, `SERVING` rule, dashboard. | Tomasz: first see the alert in Telegram. |
| D23 | Vision LLM | Google Gemini, Flash Lite class (default `gemini-flash-lite-latest`, setting `AI_RECEPTION_GEMINI_MODEL`). Key from Google AI Studio, only on the deploy host. | Cheap and good at a yes or no question on an image. Checked 2026-11-29: correct labels on a test frame (0 guests, 1 staff member), about 1,200 input tokens for a full frame. |
| D24 | Second alert channel | A Windows bar app for the bar staff (R21–R23, R27). Telegram stays the first channel. | Tomasz, 2026-11-29 21:33. |
| D25 | Bar app stack | Rust (ADR 0004): `eframe`/`egui` (glow), `tray-icon`, `auto-launch`, `rodio`, `ureq`, NSIS installer. In this repo: Cargo workspace, `apps/bar-app-core` (logic, tested on Linux) and `apps/bar-app` (Windows binary). The same Sandcastle loop writes it. | Tomasz, 2026-11-29 21:34: Rust. egui: small memory on an old bar PC, one binary, cross build from Linux. |
| D26 | Bar app to service | Client API over the hotel LAN (R21): SSE for alerts and state, HTTP POST for feedback, a shared bearer token. LAN only, no TLS for the demo. | Simple. The service already has an HTTP server (R16). |
| D27 | Feedback for training | Explicit feedback (button presses) and implicit feedback (staff comes or not after the alert) are labels with a `source` field (R24–R26). | Tomasz, 2026-11-29 21:33: learn from the bar staff answers. |

### Open items

- O1 Closed: the reception camera is a Lite model with plain motion detection only (issue #19). See ADR 0003.
- O5 The zone shapes (guest zone, staff zone) for the real camera view. The owner bot sets them with `npm run probe`. They go only in the local `.env`.
- O2 Dahua user for the service (view and event rights only). Tomasz gives it in a masked field.
- O3 Telegram bot token and chat id. Tomasz makes the bot with BotFather.
- O4 Free memory and CPU on the Proxmox host for the new container.
- O6 Bar PC: Windows version, GPU driver (OpenGL 2), does it reach the service on the LAN, sound output and volume.

## 6. Non-functional requirements

| ID | Requirement |
|---|---|
| N1 | Memory below 256 MB RSS. CPU low: one frame decode and crop every `FRAME_SECONDS`. |
| N2 | A failed frame (camera or NVR not reachable) is retried with exponential backoff (1 s to 60 s). No crash. |
| N3 | A Telegram or LLM error (for example HTTP 429 or 5xx) is retried with backoff. It never stops the frame loop. |
| N4 | Logs are structured (one JSON object per line). Logs never contain a password, a token, or the full camera URL with credentials. |
| N5 | Core logic has no `throw`. Errors are typed (Effect error channel). Side effects are only in Layers at the edges. |
| N6 | Line coverage of `src/core/` is 90% or more. Total line coverage is 80% or more. |

## 7. Limits and facts (A0.3)

- GitHub: public repo, Actions minutes free. Branch protection needs the Administration scope (the PAT has it).
- Telegram Bot API: one `getUpdates` reader per bot token. About 1 message per second per chat. HTTP 429 gives `retry_after`.
- Dahua HTTP API: Digest authentication. `snapshot.cgi?channel=<n>` gives one JPEG. On most firmware the channel number starts at 1. The real value is checked in the demo test.
- Gemini API: `generateContent` with inline JPEG data and a JSON response schema. Cost for each call; free tier limits per minute and per day. HTTP 429 means over the limit.
- The box (where the loop runs) cannot reach the hotel LAN until a WireGuard peer exists. CI never needs the camera.
- Claude Code: shared plan limit. The loop pauses at the limit and continues after the reset.

## 8. Access (A0.4)

- Code: the Sandcastle loop on the box writes code. Tomasz merges.
- Camera: only from the hotel LAN, or from the box through the WireGuard peer that Tomasz approved (scope: Scrypted host, Dahua cameras and NVR, Proxmox host). The real addresses are not in this repo.
- Deploy: a container on the hotel Proxmox host (manual issue).

## 9. Legal (A0.5)

- MIT licence. Dependencies are MIT or similar.
- Dahua HTTP API: the public API document of the device maker.
- Telegram Bot API: free, under Telegram terms.
- Gemini API: paid for each call, under the Google API terms.
- Bar app: Rust crates under MIT or Apache-2.0. NSIS is under the zlib licence.
- Personal data: the demo sends zone crops to the Gemini API and keeps them in the label store on the deploy host. Before real use with guests: CCTV signs, a DPIA, and a check of the LLM data terms (later).

## 10. Test decisions

| # | Decision |
|---|---|
| T1 | CI uses in-memory fakes only. It never calls a real camera or the real Telegram API. |
| T2 | Fake Dahua: a local Node HTTP server in the test (port 0) that asks for Digest authentication and returns a JPEG from `snapshot.cgi`. It can fail on request to test the backoff. Fake Gemini: a local HTTP server that returns scripted `generateContent` JSON. |
| T3 | Fake Telegram: a Layer that records calls (`sendMessage`, `editMessageText`, `answerCallbackQuery`) and returns scripted `getUpdates` results. The HTTP client of the real Layer is tested against a local fake HTTP server. |
| T4 | Time: all timers use the Effect `Clock`. Tests use `TestClock` (from `effect/testing` via `@effect/vitest`). No real `sleep` in tests. |
| T5 | Test images are made in the test (plain colours and shapes) or are small invented files in `test/fixtures/`. No real camera image is in the repo. |
| T6 | The visit state machine is a pure function `(state, input, now) => [state, commands]`. It has table tests for each rule (R5–R8, R17). |
| T7 | One end-to-end test: fake Dahua snapshot server + fake labeler (scripted labels) + fake Telegram + TestClock. It checks: one message after 10 s, reminders at 60 s steps, maximum 5, stop after a tap, edit at visit end. |
| T8 | Coverage thresholds are in `vitest.config.ts` and fail the `test` job: `src/core/**` lines 90%, all lines 80%. |
| T9 | Test data uses example addresses from RFC 5737 (`192.0.2.0/24`) and invented names only. |
| T10 | A test asserts that the logger never writes a configured secret value. |
| T11 | `ReceptionState` has a table test for all four occupancy combinations. The dashboard HTTP endpoints (`/api/state`, `/events`, `/`, `/healthz`) are tested against the real server on port 0 with a fake state service. |
| T12 | Motion gate, rate limit and debounce are pure and have table tests with `TestClock` time. A test checks that no LLM call happens when the frames do not change. |
| T13 | Client API: tested against the real server on port 0: 401 without the token, 404 when the API is off, SSE `state` at connect then `alert` and `alert-end`, snapshot `503` without a new frame, feedback `204` / `400` / `409` and no duplicate. The example JSON files in `test/fixtures/client-api/` are used by the TypeScript and the Rust tests (contract test). |
| T14 | The outcome rule (R25) is a pure function with table tests and `TestClock` time: useful, missed, explicit before implicit, window end. |
| T15 | Bar app: `bar-app-core` has unit tests on Linux (`cargo test`): SSE parser, app alert state machine, backoff, config parser, and the HTTP client against a fake service on a local port (`std::net::TcpListener`). The GUI, the tray and the sound have no CI test; they are checked in the manual test on the bar PC. CI also builds the Windows binary and the installer. |
