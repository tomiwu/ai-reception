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