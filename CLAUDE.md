# CLAUDE.md: rules for code agents in this repo (Cursor CLI and Claude Code)

Read `docs/PRD.md`, `docs/overview.md`, `GLOSSARY.md` and `docs/adr/` first.

## Language

- ONLY English, ASD-STE100 Simplified Technical English: in code comments, commit messages, PR text, docs and logs. Short sentences. One idea per sentence.

## Stack (exact versions, do not change without an issue)

- Node 24 LTS, ES modules (`"type": "module"`).
- TypeScript 7.0.2 (`typescript`). If a tool fails with 7.0.2, use 5.9.3 and write why in the PR.
- Effect 4.1.7: `effect`, `@effect/platform-node`, `@effect/vitest` (all 4.1.7).
- Vitest 5.1.2 and `@vitest/coverage-v8` 5.1.2.
- Biome 2.6.9 for format and lint.
- `@types/node` 24.19.4.
- New runtime dependencies only when the issue names them (for example `sharp` for image decode and crop).
- No web search in the loop. Read the types in `node_modules/effect` when you need an API.

## Code rules

- Core logic (`src/core/`) is pure: no I/O, no `Date.now()`, no `setTimeout`, no `process.env`.
- No `throw` in `src/`. Use typed errors (`Data.TaggedError` or `Schema.TaggedError`) in the Effect error channel. One last-resort handler in `src/main.ts`.
- Side effects only in Layers (`src/frames/`, `src/label/`, `src/notify/`, `src/config/`, `src/web/`, `src/main.ts`).
- Parse all outside data (settings, camera responses, LLM JSON, Telegram JSON) with Effect `Schema`.
- Timers use the Effect `Clock` and `Schedule`. Tests use `TestClock`.
- No `any`. No non-null `!`. No `as` casts outside tests, except `as const`.
- Never log a secret (token, password, API key, URL with credentials). Never log image bytes.
- No real IP addresses, names or hotel data in the repo. Use `192.0.2.x` (RFC 5737) and invented names. No real camera images: tests make their own images.

## Tests

- See "Test decisions" in `docs/PRD.md`. CI uses fakes only.
- Test behaviour that a user of the module can see. Do not test private details.
- Coverage thresholds are in `vitest.config.ts`. Do not lower them.

## Before each commit

Run `scripts/precommit.sh`. It runs format check, lint, typecheck, tests with coverage, and build. All must pass.

## Git

- One branch and one PR per issue. Commit message starts with `RALPH: #<issue>` (loop) and has a `## Verification` section with the command and the real output tail.
- Do not edit `docs/PRD.md`, `.sandcastle/`, `.claude/`, `.cursor/`.
- Do not push, open PRs, merge, or call `gh api`. The host does that. Only Tomasz merges.
