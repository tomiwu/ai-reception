# Glossary

| Term | Meaning |
|---|---|
| Guest zone | The area in front of the reception desk where a guest stands. It is set on the camera as a rule region. |
| Staff zone | The area behind the desk where the receptionist stands. It is set on the camera as a second rule region. |
| ReceptionState | The live state from zone occupancy: `EMPTY`, `STAFF_ONLY`, `GUEST_WAITING`, `SERVING`. |
| Dashboard | A web page served by the service on the hotel LAN. It shows the ReceptionState, the wait time and recent events. |
| SSE | Server-Sent Events. The dashboard gets live updates over one HTTP connection. |
| Wait | A person stays in the guest zone for `WAIT_SECONDS` (default 10) or more. |
| Visit | The time from the wait start until the guest zone is empty for `EMPTY_SECONDS` (default 15). One visit gives one Telegram message. |
| Reminder | A second or later message for the same visit, every `REMINDER_SECONDS` (default 60), maximum `MAX_REMINDERS` (default 5). |
| Acknowledge | A tap on "I am coming". It stops the reminders of the visit. |
| Edge detection | Person detection that the camera does itself. The service gets only events, not video. |
| Event source | A component that gives a stream of `CameraEvent` values. First one: Dahua HTTP event API. |
| CameraEvent | One parsed event: code, action (`Start`, `Stop`, `Pulse`), channel index, optional data, receive time. |
| Edge mode | The camera rule measures the wait time. `Start` means "a person waits". |
| Fallback mode | The camera only says "a person is present" (`SmartMotionHuman`). The service measures the wait time. |
| Dahua event API | `GET /cgi-bin/eventManager.cgi?action=attach&codes=[...]` with Digest authentication. A long-lived `multipart/x-mixed-replace` response. |
| StayDetection | Dahua rule: a person stays in a region longer than a set time. |
| WanderDetection | Dahua loitering rule. |
| QueueStayDetection | Dahua queue rule: stay time in a queue region. |
| CrossRegionDetection | Dahua intrusion rule. Some firmware has a time threshold. |
| SmartMotionHuman | Dahua smart motion detection, person class. |
| NVR | Network video recorder. It can forward camera events. On an NVR, `index` is the channel. |
| Scrypted | A home video platform on the hotel LAN. It gives live view and rebroadcast. Not used by the demo. |
| Sandcastle loop | The coding loop on the box. The Cursor CLI (Composer) writes code in a Podman container, Claude Code reviews it, one PR per issue. |
| Layer | An Effect value that builds a service (for example the Telegram client) and its resources. |
| TestClock | The Effect test clock. Tests move time forward without a real wait. |
