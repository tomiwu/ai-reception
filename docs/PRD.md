# PRD: ai-reception

Status: accepted for the demo (2026-11-29). Owner: Tomasz Wu. Owner bot: Recepcja Detektor (Grok Bot).
Language: English, ASD-STE100 Simplified Technical English.

## 1. Problem

A guest comes to the reception desk of a small hotel. Sometimes no staff member is at the desk. The guest waits, and nobody knows about it.

## 2. Goal (demo)

A small service sends a Telegram message to the owner when a person waits in the guest zone in front of the desk for 10 seconds or more. The service uses the IP camera that is already at the reception. The camera does the person detection itself (edge detection). The service only reads the camera events, counts time, and sends messages.

## 3. Users

- **Owner** (Tomasz): gets the Telegram message and taps "I am coming". For the demo, he is the only receiver.
- **Staff** (later): a Telegram group for reception staff.

## 4. Scope

### 4.1 In scope (demo)

| ID | Requirement |
|---|---|
| R1 | Read events from a Dahua camera or a Dahua NVR with the HTTP event API (`/cgi-bin/eventManager.cgi?action=attach`), with HTTP Digest authentication. Keep the connection open. Reconnect with backoff when it closes. |
| R2 | Parse the `multipart/x-mixed-replace` body. Each part has `Code=<code>;action=Start\|Stop\|Pulse;index=<n>` and an optional `data={json}`. Unknown codes and bad parts are logged and ignored. They never stop the service. |
| R3 | Edge mode (preferred): a stay rule on the camera (`StayDetection`, `WanderDetection`, `QueueStayDetection`, or `CrossRegionDetection` with a time threshold) sends `Start` when a person waits. `Start` starts a visit. `Stop` ends the visit. |
| R4 | Fallback mode: `SmartMotionHuman` `Start`/`Stop` plus a software dwell timer. The wait starts when presence lasts `WAIT_SECONDS` (default 10). |
| R5 | A visit ends when the zone is empty for `EMPTY_SECONDS` (default 15). A new `Start` inside this time continues the same visit. |
| R6 | One Telegram message when the wait starts. Then one reminder every `REMINDER_SECONDS` (default 60) while the visit continues, maximum `MAX_REMINDERS` (default 5). |
| R7 | The message has an inline button "I am coming". A tap stops the reminders and edits the message (for example "Coming: Tomasz, 12:03:15"). The service reads taps with Telegram `getUpdates` long polling. No public webhook is needed. |
| R8 | When the visit ends, the service edits the message to "Guest left" (or "Served") and stops reminders. |
| R9 | Only the configured chat id gets messages. Taps from other chats are ignored. |
| R10 | All settings come from environment variables with the prefix `AI_RECEPTION_`. A local `.env` file is optional. The service validates the settings at start and stops with a clear error when a setting is bad. |
| R11 | The service runs in a Docker container (Docker image plus `compose.yaml`) in a small LXC or VM on the hotel Proxmox host. |
| R12 | The service stores no images. It logs no secrets. |
| R13 | A probe command (`npm run probe`) connects to the camera and prints the event codes it receives, for setup. It sends no Telegram messages. |
| R14 | Two zones: a guest zone (in front of the desk) and a staff zone (behind the desk). Each zone is one camera rule (for example two `CrossRegionDetection` or `SmartMotionHuman` regions, or two rule indexes). The mapping "event code + rule or channel index -> zone" is a setting. |
| R15 | `ReceptionState` comes only from zone occupancy: `EMPTY` (nobody), `STAFF_ONLY` (only staff zone occupied), `GUEST_WAITING` (guest zone occupied, staff zone empty), `SERVING` (both zones occupied). |
| R16 | A dashboard web page, served by the service on the hotel LAN (default port 8080, setting `AI_RECEPTION_HTTP_PORT`). It shows the live `ReceptionState`, the current wait time of the guest, and the last 50 events (time, zone, change). It updates live with Server-Sent Events (`/events`). JSON endpoint `/api/state`. Health endpoint `/healthz`. No login for the demo (LAN only). |
| R17 | When the state is `SERVING`, the visit is "being served": reminders stop, and the message is edited to "Serving". The Telegram alert (R6) is sent only for `GUEST_WAITING` that lasts `WAIT_SECONDS`. |

### 4.2 Out of scope (demo)

- A Scrypted plugin (see ADR 0001).
- Own video analysis on the RTSP stream (later, only if the camera has no usable rule; see ADR 0002).
- Staff vs guest classification by appearance. The demo uses zones only (guest zone and staff zone).
- Quiet hours. The service is active 24 hours.
- Privacy controls (GDPR, DPIA, signs). This is a demo for the owner only. No image is stored.
- A bell or chime output.
- Kubernetes.

### 4.3 Later (issues with priority low)

- L1 (now in scope as R14–R17, after the first Telegram demo): staff zone, `ReceptionState`, dashboard.
- L2 Distillation: a large vision-language model labels sample frames as `waiting` / `being_served` / `passing`. A small classifier learns these labels and runs next to the service.
- L3 Optional snapshot in the Telegram message (off by default; owner OK needed).
- L4 Bell or chime output.
- L5 Other event sources: Scrypted SDK client, or own detector (RTSP + person detector + tracker).
- L6 Staff Telegram group.

## 5. Decisions (veto allowed)

| # | Question | Decision | Reason |
|---|---|---|---|
| D1 | Hardware or software? | Software only. Use the existing reception camera. | Tomasz: the camera already exists. |
| D2 | Where is detection done? | On the camera (edge). Dahua stay / loitering / queue / intrusion rule. Fallback: `SmartMotionHuman` plus software timer. | Tomasz prefers edge detection. No GPU and no video on our side. |
| D3 | Scrypted plugin or own service? | Own service (ADR 0001). | Scrypted does not forward Dahua stay events. Own service is easy to test in CI. |
| D4 | Event source design | One `EventSource` interface. First implementation: Dahua HTTP event API. Later: Scrypted, own RTSP detector. | New sources plug in without a change to the visit logic. |
| D5 | Wait rule | Person in guest zone for 10 s or more (setting). Visit ends after the zone is empty for 15 s (setting). | Grill answer Q2/Q6. |
| D6 | Staff vs guest | Zones only: guest zone and staff zone (R14). Classification by appearance is later (L2). | Simple first. |
| D7 | Notification | Telegram Bot API, only to Tomasz's chat id. New bot from BotFather (not the family automations bot). | Telegram allows one `getUpdates` reader per bot. |
| D8 | Repeat rule | One message at wait start. Reminder every 60 s while waiting, maximum 5. "I am coming" stops reminders. | Grill answer R6. |
| D9 | Quiet hours | None. Active 24 hours. | Tomasz: no quiet hours. |
| D10 | Privacy | Not covered for the demo. No image storage. Snapshot option off by default (later issue). | Tomasz: demo only, privacy later. |
| D11 | Where it runs | A new small container on the hotel Proxmox host. Docker image plus compose. Kubernetes is optional and later. | Grill answer R3. |
| D12 (PS1) | Repository name | `tomiwu/ai-reception` | Tomasz: "AI reception", the project can grow. |
| D13 (PS2) | Visibility | Public, MIT licence. No IP addresses, passwords, names or hotel data in the repo. Real values go in a local `.env` file only. | Tomasz: "it can be public". |
| D14 (PS3) | GitHub token | Fine-grained PAT for this repo only (Contents, Issues, Pull requests, Workflows, Administration: read/write). On the box only, in `.sandcastle/.env` (gitignored). | Blueprint default. |
| D15 (PS4) | Other secrets | `AI_RECEPTION_TELEGRAM_BOT_TOKEN`, `AI_RECEPTION_TELEGRAM_CHAT_ID`, `AI_RECEPTION_DAHUA_URL`, `AI_RECEPTION_DAHUA_USER`, `AI_RECEPTION_DAHUA_PASSWORD`. Only on the deploy host. CI does not need them. Loop webhook: `LOOP_WEBHOOK_URL`, `LOOP_WEBHOOK_KEY` in a file outside the repo. | Package prefix rule (A3.4). |
| D16 (PS5) | Stack | Node 24 LTS, TypeScript 7.0.2 (fallback 5.9.3 if a tool fails), Effect 4.1.7 (`effect`, `@effect/platform-node`, `@effect/vitest`), Vitest 5.1.2 with `@vitest/coverage-v8` 5.1.2, Biome 2.6.9. ES modules. | Tomasz: TypeScript with Effect. |
| D17 (PS6) | Required CI jobs | GitHub Actions: `format`, `lint`, `typecheck`, `test` (with coverage thresholds), `build`. No "skip if missing" steps. Public repo: Actions minutes are free. | Blueprint A3.2. |
| D18 | Merge rule | One branch and one PR per issue. Squash merge only when ALL checks pass. The loop never merges: it labels a green PR `ready-for-merge` and stops on that issue. Tomasz gives the OK and merges. | Tomasz's code rules. |
| D19 | Coding agent | Sandcastle loop on the box (Podman). The local Cursor CLI (`agent`) with the Composer model (`composer-2.5`, newest Composer on 2026-11-29) writes the code (implementer, fixer, merge resolver). Independent review with a different model: Claude Code (Opus). If Claude is at its limit, the review uses the Cursor CLI with `claude-opus-5-5-medium` (not Composer). Fixer: up to 3 tries. Never Cursor cloud agents. | Tomasz, 2026-11-29 18:54. |
| D20 | Branch protection | On `main`: required checks `format`, `lint`, `typecheck`, `test`, `build` (strict), no force push, no deletion, linear history, squash merge only, admins included. | Blueprint A3.3. |
| D21 | Dashboard and reception state | `ReceptionState` = `EMPTY` \| `STAFF_ONLY` \| `GUEST_WAITING` \| `SERVING`, computed from zone occupancy (pure function). The service serves a dashboard page on the LAN with live state (SSE), wait time and recent events. Plain HTML, CSS and a small script from the service; no front-end framework. | Tomasz, 2026-11-29 18:54. |
| D22 | Order of work | First goal: the Telegram demo alert (guest zone only). The staff zone, `ReceptionState` and the dashboard come after that slice. | Tomasz: first see the alert in Telegram. |

### Open items

- O1 Which camera is the reception camera, its model, and which stay rule it has. Needs the VPN tunnel (manual issue).
- O2 Dahua user for the service (view and event rights only). Tomasz gives it in a masked field.
- O3 Telegram bot token and chat id. Tomasz makes the bot with BotFather.
- O4 Free memory and CPU on the Proxmox host for the new container.

## 6. Non-functional requirements

| ID | Requirement |
|---|---|
| N1 | Memory below 128 MB RSS. CPU near zero when idle. |
| N2 | A lost camera connection reconnects with exponential backoff (1 s to 60 s). No crash. |
| N3 | A Telegram error (for example HTTP 429 or 5xx) is retried with backoff. It never stops the event reading. |
| N4 | Logs are structured (one JSON object per line). Logs never contain a password, a token, or the full camera URL with credentials. |
| N5 | Core logic has no `throw`. Errors are typed (Effect error channel). Side effects are only in Layers at the edges. |
| N6 | Line coverage of `src/core/` is 90% or more. Total line coverage is 80% or more. |

## 7. Limits and facts (A0.3)

- GitHub: public repo, Actions minutes free. Branch protection needs the Administration scope (the PAT has it).
- Telegram Bot API: one `getUpdates` reader per bot token. About 1 message per second per chat. HTTP 429 gives `retry_after`.
- Dahua HTTP API: Digest authentication. On an NVR, `index` is the channel number (usually from 0). Some firmware sends `data` JSON with boxes in a 0–8192 grid.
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
- Personal data: the demo stores no images and no personal data. Before real use with guests: CCTV signs and a DPIA (later).

## 10. Test decisions

| # | Decision |
|---|---|
| T1 | CI uses in-memory fakes only. It never calls a real camera or the real Telegram API. |
| T2 | Fake Dahua: a local Node HTTP server in the test (port 0) that asks for Digest authentication and streams multipart parts. It can close the stream to test reconnect. |
| T3 | Fake Telegram: a Layer that records calls (`sendMessage`, `editMessageText`, `answerCallbackQuery`) and returns scripted `getUpdates` results. The HTTP client of the real Layer is tested against a local fake HTTP server. |
| T4 | Time: all timers use the Effect `Clock`. Tests use `TestClock` (from `effect/testing` via `@effect/vitest`). No real `sleep` in tests. |
| T5 | Parser tests use fixtures in `test/fixtures/` taken from the Dahua API document format (no real camera data). Include a split part (one part in two chunks), two parts in one chunk, `data` JSON over many lines, and a bad part. |
| T6 | The visit state machine is a pure function `(state, input, now) => [state, commands]`. It has table tests for each rule (R3–R8). |
| T7 | One end-to-end test: fake Dahua server + fake Telegram + TestClock. It checks: one message after 10 s, reminders at 60 s steps, maximum 5, stop after a tap, edit at visit end. |
| T8 | Coverage thresholds are in `vitest.config.ts` and fail the `test` job: `src/core/**` lines 90%, all lines 80%. |
| T9 | Test data uses example addresses from RFC 5737 (`192.0.2.0/24`) and invented names only. |
| T10 | A test asserts that the logger never writes a configured secret value. |
| T11 | `ReceptionState` has a table test for all four occupancy combinations. The dashboard HTTP endpoints (`/api/state`, `/events`, `/`, `/healthz`) are tested against the real server on port 0 with a fake event source. |
