# ai-reception

AI reception: a small service that detects a guest who waits at a hotel reception desk and sends a Telegram message.

Status: demo in development. See [docs/PRD.md](docs/PRD.md).

## What it does

- Reads person events from the existing IP camera (Dahua HTTP event API). The camera does the person detection (edge detection). No video goes to the service.
- When a person waits in the guest zone for 10 seconds (setting), it sends one Telegram message with a button "I am coming".
- It sends a reminder every 60 seconds while the guest waits (maximum 5). The button stops the reminders.
- It stores no images.

## Documents

- [PRD](docs/PRD.md) (requirements, decisions, test decisions)
- [Overview](docs/overview.md)
- [Glossary](GLOSSARY.md)
- [ADR 0001: own service, not a Scrypted plugin](docs/adr/0001-own-service-not-scrypted-plugin.md)
- [ADR 0002: edge events from the Dahua camera](docs/adr/0002-edge-events-from-dahua.md)
- [Rules for code agents](CLAUDE.md)

The service also serves a small dashboard on the hotel LAN: the live reception state (EMPTY, STAFF_ONLY, GUEST_WAITING, SERVING), the wait time and recent events.

## Stack

Node 24, TypeScript 7, Effect 4, Vitest 5, Biome 2. Runs in a Docker container.

## Licence

MIT. See [LICENSE](LICENSE). This repository is public. It contains no real addresses, credentials or hotel data. Real settings go in a local `.env` file only.

## Settings

All settings use the environment variable prefix `AI_RECEPTION_`. See [config.example.env](config.example.env) for every key and example values.

On the deploy host you can put settings in a local `.env` file and load it with your process manager or Docker Compose `env_file`. The service validates all settings at start. A bad value stops the service with a clear error. Secrets are not printed in errors or logs.
