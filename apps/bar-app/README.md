# Bar app (Windows)

The Windows desktop client for hotel bar staff. It connects to the ai-reception client API (`docs/client-api.md`).

## Build

On Linux (cross build for Windows GNU):

```bash
npm run bar-app:build-win
```

The binary is at `target/x86_64-pc-windows-gnu/release/bar-app.exe`.

On Windows (MSVC, used in CI):

```bash
cargo build --release -p bar-app
```

## Test and lint

Core logic lives in `bar-app-core` and runs tests on Linux:

```bash
npm run rust:check
```

## Config file

The app reads `bar-app.toml` (path is chosen by the installer in a later issue). Fields:

| Key                | Meaning                                                   |
| ------------------ | --------------------------------------------------------- |
| `service_url`      | Base URL of the service on the LAN                        |
| `token`            | Bearer token (`AI_RECEPTION_CLIENT_TOKEN` on the service) |
| `client_name`      | PC name sent with feedback                                |
| `snapshot_seconds` | Snapshot poll interval (default `1.5`)                    |
| `beep_seconds`     | Beep interval while alerting (default `2`)                |
| `volume`           | Beep volume `0.0`–`1.0` (default `1.0`)                   |
| `window_width`     | Alert window width in px (default `900`)                  |
| `window_height`    | Alert window height in px (default `700`)                 |

## Demo alert (bar PC, no service)

```text
bar-app.exe --demo-alert
```

Shows the alert window with a test image and beep. Use it before the service is wired on the LAN.

## Manual test list (issue #44)

On the bar PC after install:

1. **Focus**: With another app in front, trigger a real alert (or use `--demo-alert`). The window appears, stays on top, and the taskbar entry flashes until you act.
2. **Beep**: Two short tones repeat every `beep_seconds`. The beep stops when you press a button, press Esc (mute 60 s), or the service sends `alert-end`.
3. **Image**: While alerting, the reception snapshot updates about every `snapshot_seconds`. After a failed fetch, the last image stays and a “No new frame” note appears.
4. **Buttons**: “I am coming”, “Not important”, and “False alert” stay visible below a large camera image. They post feedback (except in `--demo-alert`). Enter equals “I am coming”.

## Installer

CI job `bar-app-windows` builds `apps/bar-app/installer/bar-app-setup.exe` with NSIS and uploads `bar-app-setup.exe` and `bar-app.exe` as workflow artifacts.
