# Context

You work on `{{PROJECT}}`, issue #{{ISSUE}}, branch `{{BRANCH}}`. Do only this issue.

The host writes the full issue (body and comments) to `.sandcastle/context/issue.json` (git-ignored). If the text below is cut, read that file.

<!-- inline-start: .sandcastle/context/issue.json -->

!`mkdir -p .sandcastle/context && printf '*\n' > .sandcastle/context/.gitignore && gh issue view {{ISSUE}} --json number,title,body,comments --jq '{number, title, body, comments: [.comments[].body]}' > .sandcastle/context/issue.json && head -c 15000 .sandcastle/context/issue.json && echo && echo "[Full issue: .sandcastle/context/issue.json ($(wc -c < .sandcastle/context/issue.json) bytes).]"`

<!-- inline-end -->

## Recent commits

!`git log --oneline -10`

# Task

1. Read the issue and its acceptance criteria. Read only the `docs/PRD.md` sections that the issue names. Read `CLAUDE.md`.
2. Read the source files and the tests that the change touches.
3. Use Red-Green-Refactor: a failing test first, then the code.
4. Run all commands in `.sandcastle/checks.json`. Fix all failures.
5. Make one commit. Start the message with `RALPH: #{{ISSUE}}`. Write the task, the key decisions and the files changed.
6. End the commit message with `## Verification`: the exact command, and a fenced block with the last lines of its real output (copy them, do not write them). For a performance issue add a before/after table with the measured numbers.

# Facts that the code does not show

- A small service that reads Dahua camera events and sends Telegram messages when a guest waits at a hotel reception (see `docs/PRD.md`, `docs/overview.md`).
- The stack and its exact versions are in `CLAUDE.md`. Do not change versions unless the issue says so. There is no web search: read the types in `node_modules` (for example `node_modules/effect/dist/dts/`) when you need an Effect 4 API.
- Code, comments, commits and docs are English (ASD-STE100).
- Tests do not use the network, a real camera or the real Telegram API. Use fakes, local test servers on port 0, `TestClock`, and invented data (`192.0.2.x` addresses). No secrets, real IP addresses, names or hotel data anywhere.
- The host pushes and opens the PR. Nobody but Tomasz merges. Do not edit `docs/PRD.md`, `.sandcastle/`, `.claude/` or `.cursor/`. Edit `.github/` only when the issue tells you to. If the CI must change, describe the change with `gh issue comment {{ISSUE}}`.
- If you cannot continue, write the reason with `gh issue comment {{ISSUE}}`.

When you are done, output:

<promise>COMPLETE</promise>
