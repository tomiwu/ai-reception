# Glossary

| Term | Meaning |
|---|---|
| Guest zone | The area in front of the reception desk where a guest stands. It is a rectangle or polygon on the camera image, set in the settings. |
| Staff zone | The area behind the desk where the receptionist stands (the workstation). A second shape on the camera image, set in the settings. |
| ReceptionState | The live state from zone occupancy: `EMPTY`, `STAFF_ONLY`, `GUEST_WAITING`, `SERVING`. |
| Dashboard | A web page served by the service on the hotel LAN. It shows the ReceptionState, the wait time and recent events. |
| SSE | Server-Sent Events. The dashboard gets live updates over one HTTP connection. |
| Wait | A person stays in the guest zone for `WAIT_SECONDS` (default 10) or more. |
| Visit | The time from the wait start until the guest zone is empty for `EMPTY_SECONDS` (default 15). One visit gives one Telegram message. |
| Reminder | A second or later message for the same visit, every `REMINDER_SECONDS` (default 60), maximum `MAX_REMINDERS` (default 5). |
| Acknowledge | A tap on "I am coming". It stops the reminders of the visit. |
| Frame | One still JPEG image from the camera, with its capture time. |
| Frame source | A component that gives frames. First one: Dahua `snapshot.cgi` on the NVR. Interface `FrameSource`. |
| Zone crop | The part of a frame inside one zone. The service labels crops, not full frames. |
| Labeler | A component that labels zone crops: number of persons and a confidence for each zone. Interface `Labeler`. First one: Gemini. |
| Zone label | The result for one zone crop: `persons` (0 or more), `confidence` (0 to 1), model, time. |
| Motion gate | A pure check: did the zone crop change since its last label? If not, the service keeps the last label and makes no LLM call. |
| Rate limit | The maximum number of LLM calls per minute (`LLM_MAX_CALLS_PER_MINUTE`). |
| Occupancy | Is a zone occupied now? Comes from zone labels with a debounce (`OCCUPIED_FRAMES`, `EMPTY_FRAMES`). The staff zone uses sticky rules: one staff sighting marks staff, and only an LLM staff=0 label or `STAFF_EMPTY_FRAMES` frames without a sighting clear it. `STAFF_MEMORY_SECONDS` keeps staff after the last sighting. |
| Debounce | A zone changes its occupancy only after the same label for a number of frames in a row. One wrong label does not change the state. |
| Label store | A local folder (`AI_RECEPTION_DATA_DIR`) with every frame, its zone crops, the LLM labels and the human labels. It is the training set for the local classifier. Never in the repo. |
| Human label | A label that Tomasz gives in the review: `correct`, or `wrong` with the right number of persons. It overrides the LLM label. |
| Telegram review | Review photos in Telegram with the buttons "Correct" / "Wrong". The first way to make human labels. |
| Active learning | Choose the frames for human review where the labels are least sure (low confidence, or the LLM and the local model do not agree). |
| Data set export | A copy of the label store as a train / val / test split with a manifest, for training and evaluation. |
| Local classifier | Later: a small image model for each zone, trained on the label store. It runs on the CPU or a small GPU. The LLM then labels only the frames where it is not sure. |
| Bar app | A small Windows desktop app (Rust, egui) for the staff at the bar. It runs in the tray, starts with Windows, and on an alert comes to the front, shows the latest frame and beeps (ADR 0004). |
| Client API | The HTTP API of the service for the bar app: SSE events, the latest frame, feedback. Protected with a bearer token. See `docs/client-api.md`. |
| Client token | The shared secret `AI_RECEPTION_CLIENT_TOKEN`. The bar app sends it as `Authorization: Bearer`. |
| Alert | One wait alert of a visit (the `alertId` is the visit id). Telegram and the bar app show the same alert. |
| Feedback | The answer to an alert. One record in the label store with an action, a source and a channel. |
| Explicit feedback | A button press: "I am coming", "Not important", "False alert" (bar app) or the Telegram buttons. Source `human_explicit`. |
| Implicit feedback | An outcome that the service sees after an alert: a staff member comes within `OUTCOME_WINDOW_SECONDS` (`useful`), or the guest leaves and nobody came (`missed`). Source `human_implicit`. A weak label. |
| Label source | The origin of a label: `human_explicit`, `human_implicit` or `llm`. The merged label takes them in this order. |
| Channel | Where a feedback came from: `telegram`, `bar_app` or `dashboard`. |
| Cargo workspace | The Rust part of the repo: `Cargo.toml` at the root with `apps/bar-app-core` (logic) and `apps/bar-app` (Windows binary). |
| Cross build | The loop image builds the Windows binary on Linux with the `x86_64-pc-windows-gnu` target and mingw-w64. |
| Vision LLM | A large language model that reads images. Here: Google Gemini, Flash Lite class. |
| Digest authentication | The HTTP login method of Dahua devices (RFC 7616). |
| snapshot.cgi | Dahua HTTP API: `GET /cgi-bin/snapshot.cgi?channel=<n>` gives one JPEG of the channel. |
| NVR | Network video recorder. It records the cameras and gives snapshots for each channel. |
| Lite camera | A Dahua camera line with plain motion detection only. It has no stay rule and no person class. The reception camera is one. |
| Edge detection | Person detection that the camera does itself. The reception camera cannot do it (ADR 0003). |
| Scrypted | A home video platform on the hotel LAN. It gives live view and rebroadcast. Not used by the demo. |
| Sandcastle loop | The coding loop on the box. The Cursor CLI (Composer) writes code in a Podman container, Claude Code reviews it, one PR per issue. It writes the TypeScript service and the Rust bar app. |
| Layer | An Effect value that builds a service (for example the Telegram client) and its resources. |
| TestClock | The Effect test clock. Tests move time forward without a real wait. |
