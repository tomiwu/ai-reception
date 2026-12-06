# Live run

Short runbook for a first prototype on a Linux host (bare metal or Proxmox LXC/VM).

## Settings file

1. Copy [config.example.env](../config.example.env) to `.env` in the repo checkout on the host.
2. Set real values for Dahua, Telegram and Gemini. Use example addresses only in the repo.
3. Every key uses the prefix `AI_RECEPTION_`. See the example file for the full list.
4. For the live prototype, set `AI_RECEPTION_SNAPSHOT=on` so the first wait alert includes a camera picture. Reminders stay text-only.
5. Keep `AI_RECEPTION_LOCAL_MODE` at `off` or `shadow` until you read the shadow report. Change it to `on` only when you accept local labels for visit state.

## Zone setup

1. `npm ci`
2. `npm run probe` (writes `./probe-out/frame.jpg` and zone crops).
3. Change `AI_RECEPTION_GUEST_ZONE` and `AI_RECEPTION_STAFF_ZONE` in `.env`.
4. Repeat until crops match the desk. Optional: `npm run probe -- --label`.

## Start in the background

```bash
mkdir -p /var/log/ai-reception
nohup npm run live > /var/log/ai-reception/live.log 2>&1 &
```

`npm run live` loads `.env` via Node `--env-file`. To use another file:

```bash
AI_RECEPTION_ENV_FILE=/etc/ai-reception.env npm run live
```

## Stop

Find the process and send SIGTERM:

```bash
pkill -TERM -f "src/main.ts"
```

Or use the PID from `jobs` / `ps` and `kill -TERM <pid>`. The service stops the frame loop and Telegram polling cleanly.

## Read JSON logs

The service prints one JSON object per line to stdout. When you use `nohup`, open `/var/log/ai-reception/live.log`.

Useful fields:

- `level` — log level (`INFO`, `WARN`, …)
- `message` — structured object or text (`service_start`, `reception_change`, `llm_usage_period`, …)
- `timestamp` — ISO time

Example (invented host only):

```json
{"message":{"event":"service_start","dahuaHost":"192.0.2.10","frameSeconds":2},"level":"INFO","timestamp":"2026-11-30T08:00:00.000Z"}
```

Filter with `jq`:

```bash
tail -f /var/log/ai-reception/live.log | jq -c 'select(.message.event == "reception_change")'
```
## Operator settings page

1. Open `/settings` on the dashboard. It shows the live alert evaluator, the Flash-Lite prompt, the Decision 1 questions and the noul threshold.
2. Writes need `AI_RECEPTION_DASHBOARD_ADMIN_PASSWORD`. When it is not set, the page is read-only and the write routes give 403.
3. After a login, the server sets an `HttpOnly`, `SameSite=Lax` session cookie for 8 hours. A reload of the page keeps the editor open while that cookie is valid. A restart ends all sessions.
4. After `AI_RECEPTION_DASHBOARD_LOGIN_MAX_FAILURES_PER_MINUTE` failed tries (default 5) in one minute, the server refuses all login tries, also the correct password.
5. Each save writes a new immutable version in `<data dir>/operator-settings/versions/`. Then `live.json` points to it. The process uses the new version at once, with no restart.
6. A rollback does not change old versions. It writes a new version with `kind: "rollback"` and `rollbackFrom: <old id>`, which is a copy of the old settings. Thus the version list is the audit trail.
7. On the first start, the store writes the defaults as the first version. If `AI_RECEPTION_DECISION1_QUESTIONS_JSON` is set, it gives the first question list. After that, the store is the source of truth.
