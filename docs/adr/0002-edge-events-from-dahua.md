# ADR 0002: Edge events from the Dahua camera

Status: superseded by [ADR 0003](0003-software-detection-with-llm-labels.md) (2026-11-29). Date: 2026-11-29.

## Context

We must know when a person waits at the desk. Options:

1. Own video analysis: read RTSP, run a person detector and a tracker. This needs about 8 GB RAM or a GPU, and more code.
2. Edge detection: the camera has rules that measure the stay time of a person in a region. The camera sends an event.
3. Fallback: the camera sends only "person present" (`SmartMotionHuman`). We measure the time.

Tomasz prefers edge detection. The reception camera is almost certainly a Dahua camera. The exact model is not known yet.

## Decision

- The first event source is the Dahua HTTP event API: `GET /cgi-bin/eventManager.cgi?action=attach&codes=[StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman]` with Digest authentication. The service can use the camera or the NVR. The codes, the channel index and the URL are settings.
- Edge mode: a stay rule `Start` means "wait started". `Stop` means "zone empty" (the visit ends after `EMPTY_SECONDS`).
- Fallback mode: `SmartMotionHuman` `Start` / `Stop` plus a software timer (`WAIT_SECONDS`).
- The mode is a setting: `AI_RECEPTION_DETECTION_MODE=edge|fallback`. In edge mode, the service ignores `SmartMotionHuman`.
- All sources implement one `EventSource` interface: `Stream<CameraEvent, EventSourceError>`.

## Consequences

- Plus: no video leaves the camera. No GPU. Small container.
- Plus: the camera vendor tunes the detection.
- Minus: a still person can stop some rules (`WanderDetection`, `SmartMotionHuman`). The demo test (manual issue) must test a still person.
- Minus: if the camera has no stay rule, fallback mode is weaker. Then an own detector (option 1) is a later issue.
