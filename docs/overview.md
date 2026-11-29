# Overview

## What it does

The service watches the guest zone at a hotel reception. When a guest waits 10 seconds, it sends a Telegram message to the owner. It sends reminders until somebody taps "I am coming" or the guest leaves.

## Data flow

```
Dahua camera / NVR  --(HTTP multipart events, Digest auth)-->  EventSource (Dahua)
                                                                   |
                                                         CameraEvent stream
                                                                   v
                                                         Visit state machine  <-- Clock (timers)
                                                                   |
                                                              Commands
                                                                   v
                                         Notifier (Telegram sendMessage / editMessageText)
                                                                   ^
                                        Telegram getUpdates (button taps) --> Acknowledge input

Zone occupancy (guest, staff) --> ReceptionState --> Dashboard (HTTP + SSE, hotel LAN)
```

## Planned layout

```
src/
  core/            pure logic, no I/O (visit state machine, multipart parser, reminder policy)
  sources/         EventSource implementations (dahua/)
  notify/          Telegram client and notifier
  config/          settings schema (Effect Schema) and loader
  main.ts          Layers and the program
  web/             dashboard HTTP server (state API, SSE, static page)
  probe.ts         setup tool: print camera events
test/              Vitest tests and fixtures, fakes
docs/              PRD, ADRs, this file, deploy notes
```

## Main types (planned)

- `CameraEvent { code, action: "Start" | "Stop" | "Pulse", index, data?, at }`
- `EventSource` service: `events: Stream<CameraEvent, EventSourceError>`
- `VisitState`: `Idle` | `Present { since }` | `Waiting { visitId, startedAt, messageId?, reminders, acknowledged }` | `Leaving { ... emptySince }`
- `Command`: `SendWaitMessage` | `SendReminder` | `EditMessage` | `StopReminders`
- `Zone` = `guest` | `staff`; `Occupancy { guest: boolean, staff: boolean }`
- `ReceptionState` = `EMPTY` | `STAFF_ONLY` | `GUEST_WAITING` | `SERVING`
- `Notifier` service: `send`, `edit`, `answerCallback`
- `Updates` service: `Stream<ButtonTap, TelegramError>`

## Settings

All settings use the prefix `AI_RECEPTION_`. See `config.example.env` (added in the config issue). Real values go only in a local `.env` file on the deploy host.

## Where it runs

A Docker container in a small LXC or VM on the hotel Proxmox host, on the same LAN as the camera. No inbound port is needed.
