# Deploy

The service runs in a Docker container on the hotel host (Proxmox LXC or VM).

## Data volume

The label store keeps JPEG frames, zone crops and labels on the host. Set `AI_RECEPTION_DATA_DIR` to `/data` in the container. Bind-mount a host folder to `/data` in `compose.yaml`.

The data folder contains images of persons. Do not copy it into the git repo. Do not put it in backups that leave the hotel without a DPIA.

At `AI_RECEPTION_FRAME_SECONDS=2` and `AI_RECEPTION_LABEL_STORE=all`, one day keeps about 43,200 full frames. Disk use is roughly `(frame JPEG size) × 43,200` per day, plus one crop per zone per frame. Measure the real frame size on the deploy host with `npm run probe`.

## Person filter (optional)

When `AI_RECEPTION_PERSON_FILTER=on`, place the ONNX file on the host (for example `/opt/models/yolox-nano.onnx`) and set `AI_RECEPTION_PERSON_MODEL_PATH`. See [models.md](models.md). Use a Debian slim base image so native bindings for `sharp` and `onnxruntime-node` work.

## Retention

`AI_RECEPTION_LABEL_STORE_DAYS`, `AI_RECEPTION_FRAME_STORE_DAYS` and `AI_RECEPTION_DATA_MAX_GB` control automatic cleanup. A human label keeps that frame and its crops until `AI_RECEPTION_LABEL_STORE_DAYS`.