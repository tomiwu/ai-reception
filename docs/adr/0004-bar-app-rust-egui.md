# ADR 0004: Bar app for Windows in Rust (egui)

Status: proposed (2026-11-29). Date: 2026-11-29.

## Context

Tomasz, 2026-11-29 21:33: Telegram stays the first alert channel. We also need a simple Windows desktop app for the staff at the bar (the "bar app"):

- It starts with Windows and runs in the background (tray icon).
- When the service says that a guest waits (`GUEST_WAITING`, wait alert), the app comes to the front, shows the reception camera view and plays a loud beep again and again until a person acts.
- Buttons: "I am coming" (the same as in Telegram), "Not important" and "False alert".
- Each button press is a feedback label for training. Also implicit feedback: when a staff member comes to the staff zone after the alert, the alert was useful. When the guest leaves and no staff member came, the alert was missed.

Tomasz, 2026-11-29 21:34: the bar app must be written in Rust, and the same Sandcastle loop develops it in this repo.

The bar PC can be an old Windows PC. Small memory and a simple build are important.

Options (all Rust):

1. Tauri 2 with a small web UI. Good tray and installer tools. But the UI runs in WebView2 (Edge): more than 100 MB of memory with its helper processes, a web front end in a second language, and a cross build from Linux that is not simple.
2. Slint. Small and native. But a second UI language (`.slint`), and the royalty-free licence asks for an attribution. The rest of the repo is MIT.
3. egui with eframe (immediate-mode GUI, MIT or Apache-2.0). One Rust binary, about 30 to 60 MB of memory, no web runtime. It builds from Linux for `x86_64-pc-windows-gnu` with mingw-w64.

## Decision

- Stack: Rust stable (1.100 on 2026-11-29), edition 2024. `eframe` / `egui` 0.37 with the `glow` (OpenGL) renderer. `tray-icon` 0.27 for the tray icon and menu. `auto-launch` 0.6 for the start with Windows (the `HKCU\...\Run` registry key, no admin rights). `rodio` 0.23 for the beep (a tone made in code, no sound file). `ureq` 3 (blocking HTTP, no TLS: LAN only) for the service API. `image` 0.25 (JPEG only) to decode the snapshot. `serde` / `serde_json` for JSON. `single-instance` 0.3 so that only one copy runs.
- Place: a Cargo workspace at the repo root (`Cargo.toml`) with two members:
  - `apps/bar-app-core`: all logic, no GUI and no sound. The SSE parser, the alert state machine of the app (idle, alerting, acknowledged, muted), the reconnect backoff, the feedback payloads, the config file parser, and the HTTP client of the service API. It builds and tests on Linux.
  - `apps/bar-app`: the Windows binary. The window, the tray, the beep, the autostart. A thin layer on the core. It builds for `x86_64-pc-windows-gnu` (cross build in the loop image) and for `x86_64-pc-windows-msvc` (on the `windows-latest` CI runner).
- Talk to the service over the hotel LAN with the client API (`docs/client-api.md`):
  - `GET /api/v1/events`: Server-Sent Events with `state`, `alert` and `alert-end` events. The app reconnects with a backoff (1 s to 30 s) and sends `Last-Event-ID`. After a reconnect, the first `state` event tells the app the current alert, so a service restart does not lose an alert.
  - `GET /api/v1/snapshot.jpg`: the latest frame. The app asks for it every 1.5 s while the alert window is open (a live stream is later).
  - `POST /api/v1/alerts/{alertId}/feedback`: the button press.
  - All calls send `Authorization: Bearer <token>`. The token is `AI_RECEPTION_CLIENT_TOKEN` on the service and in the config file of the app (`%APPDATA%\ai-reception\bar-app.toml`, with the service URL and the PC name).
- Alert window: on `alert`, the window opens, goes to the front (focus request plus always-on-top while it alerts, plus the taskbar flash when Windows blocks the focus), shows the snapshot and the wait time, and plays the beep every 2 s until a button press or `alert-end`. Then always-on-top goes off and the window hides to the tray after 10 s.
- Installer: an NSIS installer (`makensis`, script in `apps/bar-app/installer/`). It installs for the current user (no admin), adds the Start menu entry, and turns on the autostart. CI builds it on `windows-latest` and uploads it as an artifact.
- CI jobs (all on every PR, no path filter, so they can be required checks): `rust-fmt` (`cargo fmt --all --check`), `rust-clippy` (`cargo clippy --workspace --all-targets -- -D warnings` for the core on Linux, and for the binary with `--target x86_64-pc-windows-gnu`), `rust-test` (`cargo test -p bar-app-core` on Linux), `bar-app-windows` (`windows-latest`: `cargo build --release -p bar-app` and the NSIS installer as an artifact).
- The loop: the same Sandcastle loop writes the Rust code. The loop image needs Rust (rustup, `rustfmt`, `clippy`, the `x86_64-pc-windows-gnu` target, `gcc-mingw-w64-x86-64` and `nsis`). An owner bot changes `.sandcastle/Containerfile` and builds the image again (manual issue). Then `.sandcastle/checks.json` gets the Rust checks.

## Consequences

- Plus: one small binary with low memory. It works on an old bar PC.
- Plus: the core logic has unit tests on Linux with fakes (a fake service on a local port). The loop can work on it in the Linux container.
- Plus: the cross build in the loop image finds Windows build errors before CI.
- Minus: a second language in the repo (Rust next to TypeScript). The two sides share only the documented client API. A contract test on each side uses the same example JSON files (`test/fixtures/client-api/`).
- Minus: the GUI and the sound cannot be tested in CI. Only the manual test on the bar PC checks them.
- Minus: `glow` needs an OpenGL 2 driver. A PC with only the "Microsoft Basic Display Adapter" can fail. Then we try the `wgpu` renderer.
- Minus: Windows can block a focus change from a background app. Always-on-top and the taskbar flash make the alert visible in that case.
- Minus: the camera view (the latest frame) goes to the bar PC on the LAN. It is only in memory there. This is a change to PRD D10. The owner must agree before real use with guests.
- Required checks on `main` (PRD D20) do not include the new jobs yet. Tomasz adds them to the branch protection after the first Rust PR is merged.

## Issues

#37 loop image with Rust (manual), #38 client API, #39 feedback labels and outcome, #40 bar app scaffold and CI, #41 bar app core, #42 alert window, #43 tray, autostart and installer, #44 install and test on the bar PC (manual). Changed issues: #32 (label `source` and `channel`), #33 (`source` in the export and the evaluation).
