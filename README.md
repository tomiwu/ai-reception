# ai-reception

AI reception: a small service that detects a guest who waits at a hotel reception desk and sends a Telegram message.

Status: demo in development. See [docs/PRD.md](docs/PRD.md).

## What it does

- Takes a still frame from the existing IP camera (through the NVR) every 2 seconds. The camera has no person detection of its own.
- Cuts the frame into zones (guest zone in front of the desk, staff zone behind it). A cheap vision LLM (Gemini) counts the persons in each zone. When a zone does not change, the service makes no LLM call.
- When a person waits in the guest zone for 10 seconds (setting), it sends one Telegram message with a button "I am coming".
- It sends a reminder every 60 seconds while the guest waits (maximum 5). The button stops the reminders.
- It keeps every frame, its zone crops and the labels in a local data folder on the host (never in this repository). Tomasz checks some labels in Telegram ("Correct" / "Wrong"). This is the data set for a small local model later.

## Documents

- [PRD](docs/PRD.md) (requirements, decisions, test decisions)
- [Overview](docs/overview.md)
- [Glossary](GLOSSARY.md)
- [ADR 0001: own service, not a Scrypted plugin](docs/adr/0001-own-service-not-scrypted-plugin.md)
- [ADR 0002: edge events from the Dahua camera](docs/adr/0002-edge-events-from-dahua.md) (superseded)
- [ADR 0003: software detection with LLM labels](docs/adr/0003-software-detection-with-llm-labels.md)
- [ADR 0004: bar app for Windows in Rust](docs/adr/0004-bar-app-rust-egui.md)
- [Client API](docs/client-api.md) (for the bar app)
- [Rules for code agents](CLAUDE.md)

## Dashboard

On the hotel LAN the service serves one HTML page at `GET /` (same port as `AI_RECEPTION_HTTP_PORT`, default 8080). Open it on a back-office screen or a phone on the Wi‑Fi. The page has no login and loads no external assets.

It connects to `/events` with Server-Sent Events and shows:

- A large state tile: `EMPTY`, `STAFF_ONLY`, `GUEST_WAITING` (pulsing), or `SERVING`.
- The guest wait time (`mm:ss`), counting up in the browser while the guest waits.
- The last 20 zone change events (time in `Europe/Warsaw`, zone, change, new state).
- Camera last-frame time and the latest zone labels with confidence.
- A short message when the SSE connection drops (the browser reconnects by itself).

JSON snapshot: `GET /api/state`. Health: `GET /healthz`.

The bar app (planned) is a small Windows app for the bar staff. It runs in the tray, comes to the front with the latest camera frame and a beep when a guest waits, and sends the staff answer back as a training label.

## Stack

Service: Node 24, TypeScript 7, Effect 4, Vitest 5, Biome 2. Runs in a Docker container. Bar app: Rust, egui (ADR 0004).

## Licence

MIT. See [LICENSE](LICENSE). This repository is public. It contains no real addresses, credentials, camera images or hotel data. Real settings go in a local `.env` file only.

## Settings

All settings use the environment variable prefix `AI_RECEPTION_`. See [config.example.env](config.example.env) for every key and example values.

On the deploy host you can put settings in a local `.env` file and load it with your process manager or Docker Compose `env_file`. The service validates all settings at start. A bad value stops the service with a clear error. Secrets are not printed in errors or logs.

The keys `AI_RECEPTION_DAHUA_CODES` and `AI_RECEPTION_DETECTION_MODE` come from ADR 0002 (Dahua events). The service does not use them with software detection (ADR 0003). Issue #28 removes them.

## Setup: set the zones

1. Copy [config.example.env](config.example.env) to a local `.env` on the host.
2. Set the Dahua, Telegram and Gemini keys.
3. Run `npm run probe` (optional output folder, default `./probe-out`). It writes `frame.jpg` and `crop-guest.jpg` / `crop-staff.jpg`.
4. Adjust `AI_RECEPTION_GUEST_ZONE` and `AI_RECEPTION_STAFF_ZONE` in `.env` until the crops match the desk layout.
5. Run `npm run probe -- --label` once to print one LLM label and token count. It sends no Telegram messages.

## Test-set replay

Replay runs one Flash-Lite prompt or one Decision 1 question list on every human-rated frame. It stores the new answers. It does not change the live evaluator.

`npm run evaluation:replay -- --help` prints the command.

```
npm run evaluation:replay -- --evaluator flash_lite --draft-prompt "Count only waiting guests."
npm run evaluation:replay -- --evaluator flash_lite --prompt-version <id> --model <gemini model id>
npm run evaluation:replay -- --evaluator decision1 --question-version <id>
npm run evaluation:replay -- --evaluator decision1 --draft-questions '<json array>'
```

The evaluation page has the same actions. Omit `--question-version` to use the configured Decision 1 list.

## Run

1. Copy [config.example.env](config.example.env) to `.env` and set every value.
2. `npm ci`
3. `npm run build`
4. `npm start`

For a live run from source without a build, see [docs/live.md](docs/live.md) and `npm run live`.
