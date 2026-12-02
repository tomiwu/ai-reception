# Overview

## What it does

The service watches the guest zone at a hotel reception. It takes still frames from the existing camera and asks a cheap vision LLM if a person is in each zone. When a guest waits 10 seconds, it sends a Telegram message to the owner. It sends reminders until somebody taps "I am coming" or the guest leaves. When no frame arrives for `CAMERA_STALE_SECONDS` (default 30) during an open visit, reminders pause and the wait message is edited once to "Camera not available." The visit stays open until zone occupancy says the guest left. When frames return, the next reminder waits one reminder interval. It does not catch up the gap.

## Data flow

```
NVR channel  --(snapshot.cgi, Digest auth, every FRAME_SECONDS)-->  FrameSource (Dahua)
                                                                        |
                                                                      Frame
                                                                        v
                                                     Zone crops (guest, staff; shapes from settings)
                                                                        |
                                          Motion gate + rate limit (no change -> keep last label)
                                                                        |
                                                                        v
                                         Labeler (Gemini, JSON)  -->  Label store (data dir, off repo)
                                                                        |
                                                                   Zone labels
                                                                        v
                                    Occupancy (debounce)  -->  ReceptionState  -->  Dashboard (HTTP + SSE, hotel LAN)
                                                                        |
                                                              guest zone occupancy
                                                                        v
                                                               Visit state machine  <-- Clock (timers)
                                                                        |
                                                                    Commands
                                                                        v
                                               Notifier (Telegram sendMessage / editMessageText)
                                                                        ^
                                  Telegram getUpdates (button taps) --> Acknowledge input
```

Client API (`/api/v1/events` SSE, `/api/v1/snapshot.jpg`, feedback POST; bearer token) --> Bar app on the bar PC (Windows, Rust; ADR 0004): window to the front, latest frame, beep, buttons. Feedback (bar app and Telegram buttons) --> label store (`source: human_explicit`). Outcome rule (staff comes after the alert, or not) --> label store (`source: human_implicit`).

Label store --> Telegram review (photo + "Correct" / "Wrong") --> human labels --> data set export and evaluation.

Later (PRD L2): a fine-tuned local classifier for each zone takes the place of the LLM. The LLM labels only the crops where the classifier is not sure.

## Planned layout

```
src/
  core/            pure logic, no I/O (zone geometry, motion gate, rate limit, occupancy, ReceptionState, visit machine, reminder policy)
  frames/          FrameSource implementations (dahua/: snapshot client, Digest auth) and image operations (decode, crop)
  label/           Labeler implementations (gemini/) and the label store
  notify/          Telegram client and notifier
  config/          settings schema (Effect Schema) and loader
  web/             dashboard HTTP server (state API, SSE, static page)
  main.ts          Layers and the program
  probe.ts         setup tool: take one frame, write the zone crops, label them once
  web/api/         client API for the bar app (token, SSE, snapshot, feedback)
apps/
  bar-app-core/    Rust: bar app logic (SSE parser, alert state, backoff, config, HTTP client); tested on Linux
  bar-app/         Rust: Windows binary (egui window, tray, beep, autostart) and installer/ (NSIS)
Cargo.toml         Cargo workspace (members: apps/*)
test/              Vitest tests and fixtures, fakes (test/fixtures/client-api/: shared JSON examples)
docs/              PRD, ADRs, this file, deploy notes
```

## Main types (planned)

- `Frame { jpeg: Uint8Array, at }`
- `FrameSource` service: `capture: Effect<Frame, FrameSourceError>`
- `Zone` = `guest` | `staff`; `ZoneShape` = rectangle or polygon in relative coordinates (0 to 1)
- `ZoneCrop { zone, jpeg, thumbnail, at }`
- `ZoneLabel { zone, persons, confidence, model, at }`
- `Labeler` service: `label(crops): Effect<ZoneLabel[], LabelerError>`
- `LabelStore` service: `save(frame, crops, labels)`, `saveHuman(label)`, `read(frameId)`
- `Occupancy { guest: boolean, staff: boolean }`
- `ReceptionState` = `EMPTY` | `STAFF_ONLY` | `GUEST_WAITING` | `SERVING`
- `VisitState`: `Idle` | `Present { since }` | `Waiting { visitId, startedAt, messageId?, reminders, acknowledged }` | `Leaving { ... emptySince }`
- `Command`: `SendWaitMessage` | `SendReminder` | `EditMessage` | `StopReminders`
- `Notifier` service: `send`, `edit`, `answerCallback`
- `Feedback { alertId, frameIds, action, source: human_explicit | human_implicit, channel: telegram | bar_app | dashboard, by, at }`
- `AlertOutcome` = `useful` | `missed` (pure rule after each alert)
- `Updates` service: `Stream<ButtonTap, TelegramError>`

## Settings

All settings use the prefix `AI_RECEPTION_`. See `config.example.env` (added in the config issue). Real values (addresses, passwords, keys, zone shapes) go only in a local `.env` file on the deploy host.

## Where it runs

A Docker container in a small LXC or VM on the hotel Proxmox host, on the same LAN as the NVR. It needs outbound HTTPS to the Telegram and Gemini APIs. No inbound port from the internet is needed (the dashboard and the client API are LAN only). The bar app runs on the bar PC and connects to the service on the LAN. The label store is a volume on the host.
