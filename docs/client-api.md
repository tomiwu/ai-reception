# Client API (bar app and later clients)

Status: implemented in the service (#38, ADR 0004). The label store part of the feedback comes with the feedback issue. The service gives this API on the hotel LAN, on the dashboard port (`AI_RECEPTION_HTTP_PORT`). The bar app (Windows, Rust) is the first client.

## Authentication

Every request sends `Authorization: Bearer <token>`. The service compares it with `AI_RECEPTION_CLIENT_TOKEN` (constant-time compare). No token, or a wrong token, gives `401`. When `AI_RECEPTION_CLIENT_TOKEN` is not set, the API is off and every path gives `404`. The token is never logged.

## `GET /api/v1/events` (Server-Sent Events)

`Content-Type: text/event-stream`. Each event has an `id:` (a number that only goes up in one service run, with the run id: `<runId>-<n>`), an `event:` name and one `data:` line with JSON. A comment line (`: keep-alive`) every 15 s.

At connect, the service sends one `state` event with the current alert (or `null`). Thus a client that reconnects after a service restart gets the current alert again. The service does not replay old events.

| Event | Data |
|---|---|
| `state` | `{ "state": "EMPTY" \| "STAFF_ONLY" \| "GUEST_WAITING" \| "SERVING", "since": "<ISO time>", "alert": Alert \| null }` |
| `alert` | `Alert` (a new wait alert, or a reminder: `reminders` goes up) |
| `alert-end` | `{ "alertId": "<id>", "reason": "acknowledged" \| "served" \| "left" \| "dismissed", "by": "<name>" \| null, "at": "<ISO time>" }` |

`Alert` = `{ "alertId": "<visitId>", "startedAt": "<ISO time>", "waitSeconds": 12, "reminders": 0, "acknowledgedBy": null | "<name>" }`.

## `GET /api/v1/snapshot.jpg`

The latest full frame from the frame source (JPEG, from memory, no file). `Cache-Control: no-store`. Header `X-Frame-At: <ISO time>`. `503` when no frame is less than `AI_RECEPTION_CAMERA_STALE_SECONDS` old (default 30 s).

## `POST /api/v1/alerts/{alertId}/feedback`

Body (JSON): `{ "action": "coming" | "not_important" | "false_alert", "client": "<PC name>", "at": "<ISO time>" }`.

- `coming`: the same as "I am coming" in Telegram. The reminders stop, and the Telegram message is edited (for example "Coming: bar, 21:40:05").
- `not_important` and `false_alert` end the alert: the service sends `alert-end` with `reason: "dismissed"`, `by` = `client` and `at` = the `at` of the body.
- `not_important`: a real person, but no need to come (for example a staff member or a guest who only looks). The reminders stop.
- `false_alert`: no person in the guest zone. The reminders stop. The label store writes a human label `guest: 0` for the frames of the alert.

Answer: `204`. Unknown or ended alert: `409` (the label is still stored when the alert is in the label store). Bad body: `400`. The same press sent two times (same `alertId`, `action`, `client`, `at`) is stored one time. The second press gets `204` again, also when the alert ended after the first press.

Each press is a feedback record with `source: "human_explicit"` and `channel: "bar_app"` in the label store (PRD R24).
