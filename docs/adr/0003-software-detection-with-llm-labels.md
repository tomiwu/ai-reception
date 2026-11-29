# ADR 0003: Software detection with LLM labels

Status: accepted (2026-11-29). Date: 2026-11-29. Supersedes ADR 0002.

## Context

ADR 0002 chose edge events from the Dahua camera. The camera check (issue #19) gave these facts:

- The reception camera is a Dahua "Lite" model on the NVR. It has only plain motion detection (`VideoMotion`).
- It has no stay, loitering, queue or intrusion rule, and no person class (`SmartMotionHuman`).
- Plain motion cannot tell a person from a light change. It cannot measure the wait time of a still person.

Thus edge mode and fallback mode from ADR 0002 do not work with this camera. Tomasz decided on 2026-11-29: software detection on our side.

Options:

1. Person detector and tracker on the RTSP stream (for example YOLO). Needs more CPU or a GPU, and more code for the first demo.
2. Still frames, cut into zones, labelled by a cheap vision LLM. Simple. Costs a small amount for each call. Gives a labelled data set.
3. A small local classifier for each zone, trained on the labels from option 2. Fast and free to run. Needs a data set first.

## Decision

- Frame source: the service takes one still frame (JPEG) from the NVR channel every `FRAME_SECONDS` (default 2) with the Dahua `snapshot.cgi` and Digest authentication. The source is behind a `FrameSource` interface, so an RTSP frame reader can replace it later.
- Zones: the settings give a guest zone (in front of the counter) and a staff zone (behind the counter, at the workstation). Each zone is a rectangle or a polygon in relative coordinates (0 to 1). The service cuts one crop for each zone.
- Motion gate: the service compares each zone crop with the last labelled crop of the zone (small grey thumbnail, mean difference). When the difference is below `MOTION_THRESHOLD`, the service keeps the last label and does not call the LLM. A label older than `MAX_LABEL_AGE_SECONDS` is made again.
- Rate limit: at most `LLM_MAX_CALLS_PER_MINUTE` LLM calls. Over the limit, the service keeps the last labels and logs one warning.
- Labeler: a `Labeler` interface. First implementation: Google Gemini (`generateContent`, JSON response with a schema). The model is a setting (default `gemini-flash-lite-latest`). One call labels all zone crops of a frame: number of persons and a confidence for each zone. The key is `AI_RECEPTION_GEMINI_API_KEY`.
- Occupancy and state: the zone labels go through a short debounce (a number of frames). The result is the zone occupancy and the `ReceptionState` (`EMPTY`, `STAFF_ONLY`, `GUEST_WAITING`, `SERVING`). The visit state machine gets the guest zone occupancy and keeps the time rules (`WAIT_SECONDS`, `EMPTY_SECONDS`, reminders).
- Label store: the service writes every frame, its zone crops and the LLM labels (persons, confidence, model, time) to a local data directory (`AI_RECEPTION_DATA_DIR`). This directory is outside the repo. Retention settings delete old frames, old crops and labels, and the oldest data when the folder is too large. It is the data set for the evaluation and the fine-tuning of option 3.
- Human review: first in Telegram only. The service sends a frame or crop photo with its LLM label and the buttons "Correct" / "Wrong". On "Wrong", Tomasz picks the right label. Low-confidence labels go first (later also frames where the LLM and the local model do not agree: active learning). A human label overrides the LLM label in the label store and in the data set export. The evaluation uses human labels as ground truth. A dashboard review page is later.
- Data set export: a train / val / test split by time blocks with a manifest, and an evaluation script that compares a local model with the human and LLM labels.
- Later: a small local classifier for each zone (for example MobileNetV3, EfficientNet-Lite or a YOLO classification nano model, fine-tuned, in ONNX, on the CPU or a small GPU) does the labels. The LLM labels only the frames where the classifier has a low confidence. After that: the activity of each person (waits, talks to staff, walks past).

## Consequences

- Plus: it works with the existing camera. No new hardware.
- Plus: a still person stays "present", because each frame is labelled again (or the frame did not change).
- Plus: each LLM call makes the training set for the local classifier larger.
- Minus: one frame goes to the Gemini API for each LLM call. This is a change from ADR 0002 (no video left the camera). Privacy is not covered for the demo (PRD D10). The owner must agree before real use with guests.
- Minus: the service now stores images on the deploy host (label store, every frame). They never go into the repo. Retention settings delete old files and limit the size.
- Minus: review photos go to Tomasz's Telegram chat.
- Minus: a cost for each call. The motion gate and the rate limit keep it small. One full frame is about 1,200 input tokens. A zone crop is less.
- Minus: the delay of the alert grows by the frame interval plus the LLM time (about 2 to 4 s). The 10 s wait rule stays.
- The Dahua event stream (`eventManager.cgi`) is not used. The issues for the parser and the event source (#4, #5) are closed. The NVR `VideoMotion` event can be a later hint for the motion gate.
