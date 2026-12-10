# Deploy

The service runs in a Docker container on the hotel Proxmox host (small Debian LXC or VM).

## Host setup (Proxmox)

1. Create a Debian 12 (bookworm) LXC on Proxmox with these resources: 1 vCPU, 512 MB RAM, 4 GB disk.
2. Enable nesting on the LXC (`features: nesting=1`) so Docker can run inside.
3. Install Docker Engine and the Compose plugin on the LXC (follow the official Docker docs for Debian).
4. Open SSH from your admin network only. Use example addresses in docs; do not publish the real hotel LAN in the repo.

## Install the service

1. Copy this repository to the LXC (for example `/opt/ai-reception`). Use `git clone` or `rsync`. Do not copy a local `data/` folder from another machine.
2. On the LXC, create `.env` from `config.example.env`. Set the Dahua camera URL (example `http://192.0.2.10`), Telegram token, Gemini API key, and zones. Do not commit `.env`.

   For Telegram, set `AI_RECEPTION_TELEGRAM_CHAT_ID` at minimum. To send guest alerts to more chats than label reviews, set `AI_RECEPTION_TELEGRAM_ALERT_CHAT_IDS` and `AI_RECEPTION_TELEGRAM_REVIEW_CHAT_IDS`. When either new key is unset, it uses `AI_RECEPTION_TELEGRAM_CHAT_ID`. A chat may appear in both lists.

   Guest wait alerts have **I am coming** and **False alarm** buttons. A false-alarm tap records feedback, stops reminders, and edits the message. Per-frame **Correct / Wrong** review is off by default (`AI_RECEPTION_TELEGRAM_REVIEW=off`). Set it to `on` only when you want LLM label review messages.
3. Create a data directory on the host and set `AI_RECEPTION_DATA_DIR` in `.env` to its path (for example `./data`). Compose bind-mounts it to `/data` in the container. The container runs as user `node` (UID 1000). Give this user write access to the directory:

   ```bash
   mkdir -p data
   chown 1000:1000 data
   ```

   Keep `AI_RECEPTION_HTTP_PORT=8080`. `compose.yaml` maps port 8080 only. The dashboard listens on all interfaces (`0.0.0.0`) on the hotel LAN. Do not forward this port on the hotel edge router or expose it on the internet.

   For the bar app, set `AI_RECEPTION_CLIENT_TOKEN` to a long random secret (at least 24 characters). The bar app sends it as `Authorization: Bearer`. Use the same value in the bar app config on the bar PC. The client API (`/api/v1/*`) is for the hotel LAN only. Do not expose it on the internet.
4. From the repo root, build and start:

   ```bash
   docker compose up -d --build
   ```

5. Follow logs:

   ```bash
   docker compose logs -f
   ```

6. Check the process is up:

   ```bash
   docker compose ps
   ```

## Update

1. Pull or copy the new code to the LXC.
2. Rebuild and recreate the container:

   ```bash
   docker compose up -d --build
   ```

3. Watch logs for errors after the deploy.

## Stop

```bash
docker compose down
```

## Data volume

The label store keeps JPEG frames, zone crops and labels on the host. Set `AI_RECEPTION_DATA_DIR` to `/data` in the container. Bind-mount a host folder to `/data` in `compose.yaml`.

The data folder contains images of persons. Do not copy it into the git repo. Do not put it in backups that leave the hotel without a DPIA.

At `AI_RECEPTION_FRAME_SECONDS=2` and `AI_RECEPTION_LABEL_STORE=all`, one day keeps about 43,200 full frames. Disk use is roughly `(frame JPEG size) × 43,200` per day, plus one crop per zone per frame. Measure the real frame size on the deploy host with `npm run probe`.

## Person filter (recommended)

When `AI_RECEPTION_PERSON_FILTER=on`, place the ONNX file on the host (for example `/opt/models/yolox-s.onnx`) and set `AI_RECEPTION_PERSON_MODEL_PATH`. See [models.md](models.md). Defaults: input size 640, guest threshold 0.5 (`AI_RECEPTION_PERSON_MIN_CONFIDENCE`), staff threshold 0.2 (`AI_RECEPTION_STAFF_MIN_CONFIDENCE`), ONNX threads 2 (`AI_RECEPTION_PERSON_ONNX_THREADS`). Use a Debian slim base image so native bindings for `sharp` and `onnxruntime-node` work.

Download YOLOX-S (Apache-2.0) from `https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx`. Its SHA-256 is `c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063`. Do not commit the model file.

The detector runs on every frame. The motion gate is off by default (`AI_RECEPTION_MOTION_GATE=off`). When the person filter is off, or the detector fails on a frame, the motion gate is the cost guard again. Gemini labels alert candidates (guest in zone, no staff in zone) and the periodic training sample (`AI_RECEPTION_LLM_SAMPLE_SECONDS`, default 900). On alert candidates only, the service may run a second detector pass on the staff-zone crop. The service logs `person_detector_frame` with `inference_ms` and `gemini_frame_label` with `geminiCalls24h`.

Staff presence stays sticky after a Gemini staff=1 label until Gemini sees staff=0. Without that anchor, staff clears after two consecutive detector frames with no staff box. The staff zone uses overlap, not only the box centre.

Visit state is saved under `AI_RECEPTION_DATA_DIR` as `visit-state.json` (atomic write). After a restart the service resumes an open visit and does not send a second first alert for the same guest. Reminders, "Staff came" and "Guest left" reply to the saved alert in the main alert chat. When the file is missing or not valid, the service logs `visit_state_load_failed` and starts with no visit.

`AI_RECEPTION_VISIT_GONE_SECONDS` (default 180) ends a visit when no guest was seen for that time. Short empty gaps do not start a new visit, and the reminders pause in a gap. `AI_RECEPTION_EMPTY_SECONDS` is not used now. When it is set, the service logs `config_key_replaced` at start.

`AI_RECEPTION_VISIT_REOPEN_COOLDOWN_SECONDS` (default 120) starts when the staff zone becomes empty after "Staff came". In the cooldown, a guest gets a new visit only after the guest stays in the zone for `AI_RECEPTION_VISIT_GONE_SECONDS` with no gap. After the cooldown, the normal `AI_RECEPTION_WAIT_SECONDS` rule applies.

The service logs one JSON line for each visit event: `visit_opened`, `visit_first_alert`, `visit_reminder`, `visit_staff_came`, `visit_guest_left`, `visit_closed`, `visit_gap_started`, `visit_gap_ended` and `visit_restored`. Each line has the visit id and the reason. All lines except `visit_restored` also have the guest and staff flags (0 or 1) of the last frame.

Before each guest-wait Telegram alert, the service runs one extra Gemini call on the alert photo (face-blurred zone crops). The alert is sent only when that answer has a guest and no staff. Otherwise there is no alert. A staff=1 answer marks staff present. While the same visit still waits for staff, the service checks it again every `AI_RECEPTION_ALERT_GEMINI_RETRY_SECONDS` (default 120). When Gemini fails or the daily quota (`AI_RECEPTION_LLM_MAX_CALLS_PER_DAY`) for these calls is used, the service sends the alert as before and logs `alert_confirm_fallback`. Each call logs `alert_confirm` with `alertConfirmCalls24h`, the number of these calls in the last 24 hours.

## Retention

`AI_RECEPTION_LABEL_STORE_DAYS`, `AI_RECEPTION_FRAME_STORE_DAYS` and `AI_RECEPTION_DATA_MAX_GB` control automatic cleanup. A human label keeps that frame and its crops until `AI_RECEPTION_LABEL_STORE_DAYS`.

## Health check

The `Dockerfile` `HEALTHCHECK` calls `http://127.0.0.1:${AI_RECEPTION_HTTP_PORT}/healthz` inside the container.
