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

## Installer

CI job `bar-app-windows` builds `apps/bar-app/installer/bar-app-setup.exe` with NSIS and uploads `bar-app-setup.exe` and `bar-app.exe` as workflow artifacts.
