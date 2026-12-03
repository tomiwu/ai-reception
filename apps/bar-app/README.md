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

The app reads `%APPDATA%\\ai-reception\\bar-app.toml`. If the file is missing, the app shows a small settings form. After save, the token is never shown again. Fields:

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

1. **Install**: Run `bar-app-setup-<version>.exe`. The app starts, the tray icon appears, and autostart is on.
2. **Reboot**: After reboot the app starts from the tray without a login script. The tray icon shows disconnected until the service is reachable.
3. **Tray**: Close the window with the X button. The app stays in the tray. “Open” shows the window again. Only “Quit” stops the app.
4. **Autostart**: Turn off “Start with Windows” in the tray menu. The check box is now empty. Reboot: the app must not start. Turn it on and reboot again: the app starts.
5. **Uninstall**: Run the uninstaller while the app runs. The app stops. The program folder, the Start menu entry and the autostart Run value are removed.
6. **Focus**: With another app in front, trigger a real alert (or use tray “Test alert”). The window appears, stays on top, and the taskbar entry flashes until you act.
7. **Beep**: Two short tones repeat every `beep_seconds`. The beep stops when you press a button, press Esc (mute 60 s), or the service sends `alert-end`. Tray “Mute for 15 min” stops the beep and also mutes alerts that start in the next 15 min.
8. **Image**: While alerting, the reception snapshot updates about every `snapshot_seconds`. After a failed fetch, the last image stays and a “No new frame” note appears.
9. **Buttons**: “I am coming”, “Not important”, and “False alert” stay visible below a large camera image. They post feedback (not for the test alert). After a tray “Test alert”, a real alert still shows the camera image and posts feedback. Enter equals “I am coming”.
10. **One copy**: Start `bar-app.exe` twice. The second start opens the first window and exits.

## Installer

CI job `bar-app-windows` builds `apps/bar-app/installer/bar-app-setup-<version>.exe` with NSIS and uploads the installer and `bar-app.exe` as workflow artifacts.

Logs: `%LOCALAPPDATA%\\ai-reception\\bar-app.log`. Each line starts with the UTC time. At 1 MB the file becomes `bar-app.log.1`. Three files stay: `bar-app.log`, `.1` and `.2`. The token is not written to the log.
