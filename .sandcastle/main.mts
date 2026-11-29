// Sandcastle loop: implement (Cursor CLI, Composer) -> review (Claude Code, other model) -> check -> PR -> wait for Tomasz (no merge).
// Generalized from the crap4s and automations loops.
//
// For each iteration, the host does these steps:
//   1. Select the open issue with the "Sandcastle" label that has no open
//      "Blocked by #N" issue. Take the highest priority label, then the lowest number.
//   2. Create a sandbox on the branch "sandcastle/issue-<N>-<time>".
//   3. Run the implementer agent, then the reviewer agent.
//   4. Run the checks from .sandcastle/checks.json in the sandbox.
//   5. If a check fails, run the fixer agent. Retry up to MAX_FIX_ATTEMPTS.
//   6. Push the branch, open a PR, wait for CI. Never merge: label ready-for-merge.
// See the policy block at the end of this file (idle polling, webhook events).
// The agents run on the local machine only (Claude Code, then the Cursor CLI). Do not use cloud agents.
//
// Loop policy (tomiwu 2026-11-13, review of the Lydia Hallie talk; helpers in loop-policy.mts):
//  1. A Claude limit ("resets 6:30pm (UTC)"): skip the other Claude models (one shared limit),
//     pause until the parsed reset on the wall clock (a suspended box does not freeze the wait).
//  2. Claude Code reads the committed .claude/settings.json: a Stop hook (exit 2 until there is a
//     commit, a clean tree, a ## Verification section, and .claude/hooks/fast-checks.sh passes).
//     Active only with LOOP_STOP_GATE=1 (this loop sets it). One forced retry (stop_hook_active).
//  3. idleTimeoutSeconds 1800 for every agent run.
//  4. Optional early host check after the implementer, before the reviewer: "earlyHostCheck" in
//     .sandcastle/checks.json (for example a cross-compile that the sandbox image cannot run).
//  5. permissions.deny in .claude/settings.json (works with --dangerously-skip-permissions).
//  6. Short prompts: only facts that the code does not show; inline issue limit 15 KB.
//  7. The reviewer checks the acceptance criteria first and lists bugs. REVIEW_MODEL.
//  8. ## Verification = the command and the pasted tail of its real output; before/after numbers.
//  9. Effort per phase (EFFORT_<PHASE>; a format/lint-only fixer uses low).
//  Status file STATUS_FILE (JSON: phase, model, issue, startedAt, lastOutputAt).
// 10. Cursor CLI fallback (tomiwu 2026-11-27, issue #58): on a Claude limit, the loop runs the same
//     phase with the local Cursor CLI (`agent --print`, CURSOR_MODEL, default composer-2.5) in the same
//     podman sandbox. Before each phase, when the parsed Claude reset time has passed, the loop goes back
//     to Claude. If the Cursor CLI also fails, the loop pauses until the Claude reset (old behavior).
//     The fallback is active only when .sandcastle/.env has a CURSOR_API_KEY line with a value (or the
//     value is in the env). CURSOR_FALLBACK=0 turns it off. .cursor/cli.json has the same deny rules as
//     .claude/settings.json. The Cursor CLI has no Stop hook: the host checks still run after the phase.
//
// Usage:
//   MAX_ITERATIONS=10 npx tsx .sandcastle/main.mts
//   DRY_RUN=1 npx tsx .sandcastle/main.mts      (print the next issue, run no agent)
//   SKIP_ISSUES=12,14 npx tsx .sandcastle/main.mts

import * as sandcastle from "@ai-hero/sandcastle";
import { podman } from "@ai-hero/sandcastle/sandboxes/podman";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  agentBeforePhase,
  CLAUDE_LIMIT,
  effortFor,
  isClaudeLabel,
  limitWait,
  modelOfLabel,
  nextAgentAfterStall,
  phaseOfName,
  sleepUntil,
  writeStatus,
} from "./loop-policy.mts";

const MAX_ITERATIONS = Number(process.env.MAX_ITERATIONS ?? "10");
const MAX_FIX_ATTEMPTS = Number(process.env.MAX_FIX_ATTEMPTS ?? "3");
const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
const AUTO_MERGE = process.env.AUTO_MERGE === "1"; // default off: open a PR, do not merge
const BASE_BRANCH = process.env.BASE_BRANCH ?? "main";
// Optional second Claude model. A Claude limit skips it (the limit is shared).
const CLAUDE_FALLBACK_MODEL = process.env.CLAUDE_FALLBACK_MODEL ?? "";
const REVIEW_MODEL = process.env.REVIEW_MODEL ?? CLAUDE_MODEL;
const PAUSE_MINUTES = Number(process.env.PAUSE_MINUTES ?? "30");
const MAX_PAUSES = Number(process.env.MAX_PAUSES ?? "12");
const LIMIT_MAX_HOURS = Number(process.env.LIMIT_MAX_HOURS ?? "6");
// Cursor CLI fallback (rule 10). Local CLI only, never Cursor cloud agents.
const CURSOR_MODEL = process.env.CURSOR_MODEL ?? "composer-2.5";
// ai-reception (Tomasz, 2026-11-29): the coding agent is the local Cursor CLI with Composer
// (CODER=cursor, the default). CODER=claude gives the old chain (Claude Code first, Cursor CLI fallback).
// The independent review uses a different model than the author: Claude Code (REVIEW_MODEL) by
// default (REVIEW_AGENT=claude). On a Claude limit or stall, the review runs with the Cursor CLI
// and REVIEW_CURSOR_MODEL (not the Composer model of the author).
const CODER = process.env.CODER ?? "cursor";
const REVIEW_AGENT = process.env.REVIEW_AGENT ?? "claude";
// Ordered list of Cursor review models. A model that the Cursor plan does not include
// ("ActionRequiredError: ... is not included in your weekly usage") moves to the next one.
// 2026-11-29: Claude, GPT and other paid models are not included in the plan; Grok models are.
const REVIEW_CURSOR_MODELS = (
  process.env.REVIEW_CURSOR_MODELS ??
  process.env.REVIEW_CURSOR_MODEL ??
  "grok-4.7-high,cursor-grok-4.6-high"
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
let reviewCursorIndex = 0;
const MODEL_NOT_AVAILABLE =
  /not included in your (?:weekly )?usage|ActionRequiredError|model not found|invalid model|unknown model/i;

// Project-specific settings. Edit .sandcastle/checks.json, not this file.
interface Config {
  setup: string;
  checks: [string, string][];
  earlyHostCheck?: string;
}
const CONFIG: Config = JSON.parse(
  readFileSync(".sandcastle/checks.json", "utf8"),
);
const CHECK_NAMES = CONFIG.checks.map(([, cmd]) => `\`${cmd}\``).join(", ");

type RunOptions = Omit<Parameters<sandcastle.Sandbox["run"]>[0], "agent">;

const STALL =
  /usage limit|rate limit|limit reached|hit your (?:[\w-]+ )?limit|quota|credit balance|overloaded|not logged in|authentication required/i;
const CONTAINER_BROKEN =
  /crun: error|OCI runtime|no such container|container .* is not running|ExecError: Command failed \(exit 127\)/i;
const MODELS = [
  CLAUDE_MODEL,
  ...(CLAUDE_FALLBACK_MODEL && CLAUDE_FALLBACK_MODEL !== CLAUDE_MODEL
    ? [CLAUDE_FALLBACK_MODEL]
    : []),
];
// Sandcastle copies only the keys of .sandcastle/.env into the sandbox (the value can come from the
// env). Thus the Cursor CLI can authenticate only when the file has the key. Never log the value.
function cursorKeyReady(): boolean {
  if (process.env.CURSOR_FALLBACK === "0") return false;
  let line = "";
  try {
    line =
      readFileSync(".sandcastle/.env", "utf8")
        .split("\n")
        .find((l) => /^\s*CURSOR_API_KEY\s*=/.test(l)) ?? "";
  } catch {
    return false;
  }
  if (!line) return false;
  const value = line.replace(/^[^=]*=/, "").trim().replace(/^["']|["']$/g, "");
  return value.length > 0 || Boolean(process.env.CURSOR_API_KEY);
}
const CURSOR_READY = cursorKeyReady();
if (CODER === "cursor" && !CURSOR_READY)
  throw new Error("CODER=cursor needs CURSOR_API_KEY in .sandcastle/.env.");
const LABELS =
  CODER === "cursor"
    ? [`Cursor CLI (${CURSOR_MODEL})`]
    : [
        ...MODELS.map((m) => `Claude Code (${m})`),
        ...(CURSOR_READY ? [`Cursor CLI (${CURSOR_MODEL})`] : []),
      ];
console.log(
  CURSOR_READY
    ? `Agent chain: ${LABELS.join(" -> ")}. A Claude limit changes to the Cursor CLI until the reset.`
    : `Agent chain: ${LABELS.join(" -> ")}. Cursor CLI fallback is off (no CURSOR_API_KEY in .sandcastle/.env, or CURSOR_FALLBACK=0).`,
);
let agentIndex = 0;
// Wall-clock time (ms) when the Claude limit resets. Undefined: Claude has no known limit.
let claudeResetAtMs: number | undefined;
let pauses = 0;
let currentIssue: number | null = null;
const PROJECT_NAME =
  process.env.PROJECT ?? process.cwd().split("/").pop() ?? "project";
const STATUS_FILE =
  process.env.STATUS_FILE ?? `/tmp/${PROJECT_NAME}-loop.status.json`;

function newestLog(name?: string): string | undefined {
  try {
    const dir = ".sandcastle/logs";
    return readdirSync(dir)
      .filter((f) => name && f.endsWith(`-${name}.log`))
      .map((f) => join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

function logTail(name?: string): string {
  const f = newestLog(name);
  try {
    return f ? readFileSync(f, "utf8").slice(-4000) : "";
  } catch {
    return "";
  }
}

// Position in the newest log of a phase. A retry in the same sandbox appends to the same log, so the
// stall check reads only the text after this position (not an old limit message of the last agent).
// A different (new) log file is read from the start.
interface LogMark { file?: string; size: number }
function logMark(name: string): LogMark {
  const file = newestLog(name);
  try {
    return { file, size: file ? statSync(file).size : 0 };
  } catch {
    return { file, size: 0 };
  }
}
function logTailSince(name: string, mark: LogMark): string {
  const f = newestLog(name);
  try {
    if (!f) return "";
    const buf = readFileSync(f);
    const from = f === mark.file && mark.size <= buf.length ? mark.size : 0;
    return buf.subarray(from).toString("utf8").slice(-4000);
  } catch {
    return "";
  }
}

function saveStatus(
  phase: string,
  note: string,
  startedAt: string,
  lastOutputAt: string | null,
): void {
  const label = LABELS[agentIndex];
  writeStatus(STATUS_FILE, {
    phase,
    model: modelOfLabel(label),
    agent: label,
    issue: currentIssue,
    startedAt,
    lastOutputAt,
    pid: process.pid,
    note,
  });
}

// Run one agent phase. A stall changes to the next model; a Claude limit skips the other Claude
// models and pauses until the parsed reset time on the wall clock, then retries.
async function runPhase(
  sandbox: sandcastle.Sandbox,
  options: RunOptions & { checkLog?: string },
) {
  const { checkLog = "", ...runOptions } = options;
  const name = options.name ?? "phase";
  const baseSha = (await sandbox.exec("git rev-parse HEAD")).stdout.trim();
  for (;;) {
    const back = agentBeforePhase(LABELS, agentIndex, claudeResetAtMs, Date.now());
    if (back !== agentIndex) {
      console.log(
        `The Claude limit reset time has passed. Change from ${LABELS[agentIndex]} back to ${LABELS[back]}.`,
      );
      agentIndex = back;
      claudeResetAtMs = undefined;
    }
    const label = LABELS[agentIndex];
    const isReviewer = name === "reviewer";
    const claudeFree = claudeResetAtMs === undefined || claudeResetAtMs <= Date.now();
    // The reviewer runs on Claude Code when REVIEW_AGENT=claude and Claude has no active limit.
    const reviewerOnClaude = isReviewer && REVIEW_AGENT === "claude" && claudeFree;
    const onCursor = isReviewer ? !reviewerOnClaude : !isClaudeLabel(label);
    const effort = effortFor(phaseOfName(name, checkLog));
    const model = onCursor
      ? isReviewer
        ? (REVIEW_CURSOR_MODELS[reviewCursorIndex] ?? CURSOR_MODEL)
        : CURSOR_MODEL
      : isReviewer
        ? REVIEW_MODEL
        : MODELS[agentIndex];
    const env = {
      LOOP_STOP_GATE: "1",
      LOOP_PHASE: name,
      LOOP_BASE_SHA: baseSha,
    };
    const startedAt = new Date().toISOString();
    const agentName = onCursor ? `Cursor CLI (${model})` : `Claude Code (${model})`;
    console.log(`Phase ${name}: agent ${agentName}${onCursor ? "" : `, effort ${effort}`}.`);
    saveStatus(name, `${agentName}, effort ${effort}`, startedAt, null);
    const beat = setInterval(() => {
      const f = newestLog(name);
      try {
        if (f)
          saveStatus(
            name,
            `${agentName}, effort ${effort}`,
            startedAt,
            new Date(statSync(f).mtimeMs).toISOString(),
          );
      } catch {
        /* next beat */
      }
    }, 30_000);
    let failure = "";
    const logStart = logMark(name);
    try {
      const result = await sandbox.run({
        idleTimeoutSeconds: 1800,
        ...runOptions,
        agent: onCursor
          ? sandcastle.cursor(model, { env })
          : sandcastle.claudeCode(model, { effort, env }),
      });
      const runLog = logTailSince(name, logStart);
      if (result.commits.length || !STALL.test(runLog)) return result;
      failure = `stall text in the agent log: ${runLog.slice(-300)}`;
    } catch (error) {
      // A broken container runtime is not a Claude limit. Do not pause and retry in the same
      // sandbox: crash, so that loop_crashed is sent and a restart creates a new sandbox.
      if (CONTAINER_BROKEN.test(`${error}`)) throw error;
      failure = `${error} ${logTailSince(name, logStart).slice(-600)}`;
      // Any error of the Cursor CLI (limit, login, prompt too long for argv) is a stall:
      // the loop then waits for Claude, as before the fallback.
      if (!onCursor && !STALL.test(failure)) throw error;
    } finally {
      clearInterval(beat);
    }
    console.log(`${agentName} stalled in ${name}: ${failure.slice(0, 300)}`);
    if (reviewerOnClaude) {
      // Review on Claude stalled: run the review with the Cursor CLI review model until Claude is free.
      claudeResetAtMs = CLAUDE_LIMIT.test(failure)
        ? limitWait(failure, Date.now(), PAUSE_MINUTES, LIMIT_MAX_HOURS).untilMs
        : Date.now() + PAUSE_MINUTES * 60_000;
      console.log(
        `Run the review again with Cursor CLI (${REVIEW_CURSOR_MODELS[reviewCursorIndex] ?? CURSOR_MODEL}).`,
      );
      continue;
    }
    if (
      isReviewer &&
      onCursor &&
      MODEL_NOT_AVAILABLE.test(failure) &&
      reviewCursorIndex + 1 < REVIEW_CURSOR_MODELS.length
    ) {
      reviewCursorIndex++;
      console.log(
        `Review model ${model} is not available. Run the review again with Cursor CLI (${REVIEW_CURSOR_MODELS[reviewCursorIndex]}).`,
      );
      continue;
    }
    if (!onCursor && CLAUDE_LIMIT.test(failure)) {
      const w = limitWait(failure, Date.now(), PAUSE_MINUTES, LIMIT_MAX_HOURS);
      claudeResetAtMs = w.untilMs;
      console.log(
        `Claude limit: Claude is free again at ${new Date(w.untilMs).toISOString()} (${w.reason}).`,
      );
    }
    const next = nextAgentAfterStall(LABELS, agentIndex, failure);
    if (next >= 0) {
      console.log(`Change from ${agentName} to ${LABELS[next]} and run ${name} again.`);
      agentIndex = next;
      continue;
    }
    if (pauses >= MAX_PAUSES)
      throw new Error(
        `All models stalled ${MAX_PAUSES + 1} times. Last error: ${failure.slice(0, 300)}`,
      );
    pauses++;
    // A known Claude reset in the future: wait for it (also after a Cursor failure).
    const w =
      claudeResetAtMs !== undefined && claudeResetAtMs > Date.now()
        ? {
            untilMs: claudeResetAtMs,
            reason: `wait for the Claude limit reset${onCursor ? " (the Cursor CLI also failed)" : ""}`,
          }
        : CLAUDE_LIMIT.test(failure) && !onCursor
          ? limitWait(failure, Date.now(), PAUSE_MINUTES, LIMIT_MAX_HOURS)
          : {
              untilMs: Date.now() + PAUSE_MINUTES * 60_000,
              reason: `fixed pause ${PAUSE_MINUTES} min`,
            };
    console.log(
      `Pause until ${new Date(w.untilMs).toISOString()} on the wall clock (${w.reason}, pause ${pauses}/${MAX_PAUSES}).`,
    );
    // lastOutputAt moves during a planned pause, so the loop-health routine sees a live loop.
    const pauseStart = new Date().toISOString();
    saveStatus("pause", `${w.reason}; resume at ${new Date(w.untilMs).toISOString()}`, pauseStart, pauseStart);
    const pauseBeat = setInterval(
      () =>
        saveStatus(
          "pause",
          `${w.reason}; resume at ${new Date(w.untilMs).toISOString()}`,
          pauseStart,
          new Date().toISOString(),
        ),
      5 * 60_000,
    );
    try {
      await sleepUntil(w.untilMs);
    } finally {
      clearInterval(pauseBeat);
    }
    agentIndex = 0;
    claudeResetAtMs = undefined;
  }
}

// Optional host check after the implementer (rule 4). Empty: no check.
function earlyHostCheck(worktree: string): { ok: boolean; log: string } {
  if (!CONFIG.earlyHostCheck) return { ok: true, log: "" };
  const r = spawnSync(
    "bash",
    [
      "-c",
      `${CONFIG.earlyHostCheck} 2>&1 | tail -n 120; exit \${PIPESTATUS[0]}`,
    ],
    {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 45 * 60_000,
    },
  );
  console.log(`Early host check: exit ${r.status ?? "none"}.`);
  return {
    ok: r.status === 0,
    log: `## early host check (\`${CONFIG.earlyHostCheck}\`)\n${r.stdout ?? ""}${r.stderr ?? ""}`,
  };
}

// Rule 8: without a Verification section with a command and its real output, add a visible note.
function withVerification(log: string): string {
  return log.includes("## Verification")
    ? log
    : `${log}\n\n## Verification\n\n**Missing: no commit has a Verification section with a command and its real output. A reviewer must add it before the merge.**`;
}

const LABEL = "Sandcastle";
// Issues to skip, for example issues that must change .github/ (GH_TOKEN has no Workflows permission).
const SKIP = new Set(
  (process.env.SKIP_ISSUES ?? "").split(",").filter(Boolean).map(Number),
);

const hooks = {
  sandbox: {
    onSandboxReady: [{ command: `${CONFIG.setup} || true` }],
  },
};

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

interface Issue {
  number: number;
  title: string;
  body: string;
  labels: { name: string }[];
}

// Priority from labels. An issue without a priority label is medium.
const PRIORITY: Record<string, number> = {
  "priority: critical": 0,
  "priority: high": 1,
  "priority: medium": 2,
  "priority: low": 3,
};
function priority(issue: Issue): number {
  const values = issue.labels
    .map((l) => PRIORITY[l.name])
    .filter((v) => v !== undefined);
  return values.length ? Math.min(...values) : PRIORITY["priority: medium"];
}

function nextIssue(merged: Set<number>): Issue | undefined {
  const open: Issue[] = JSON.parse(
    sh("gh", [
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      LABEL,
      "--limit",
      "100",
      "--json",
      "number,title,body,labels",
    ]),
  );
  const openNumbers = new Set(
    open.map((i) => i.number).filter((n) => !merged.has(n)),
  );
  open.splice(
    0,
    open.length,
    ...open.filter((i) => !merged.has(i.number) && !SKIP.has(i.number)),
  );
  const ready = open.filter((i) => {
    const blockers = [
      ...i.body.matchAll(/Blocked by\s+((?:#\d+[\s,and]*)+)/gi),
    ].flatMap((m) => [...m[1].matchAll(/#(\d+)/g)].map((n) => Number(n[1])));
    return blockers.every((b) => !openNumbers.has(b));
  });
  // Highest priority first, then lowest number. The loop reads the labels again before each iteration.
  ready.sort((a, b) => priority(a) - priority(b) || a.number - b.number);
  if (open.length && !ready.length) console.log("All open issues are blocked.");
  // The issue list can be stale just after a merge. Check the state of the issue again.
  return ready.find(
    (i) =>
      sh("gh", [
        "issue",
        "view",
        String(i.number),
        "--json",
        "state",
        "--jq",
        ".state",
      ]) === "OPEN",
  );
}

// Collect the last lines of the log of each failed CI job of a PR.
function failedCiLog(url: string): string {
  const sha = spawnSync(
    "gh",
    ["pr", "view", url, "--json", "headRefOid", "--jq", ".headRefOid"],
    { encoding: "utf8" },
  ).stdout.trim();
  const ids = spawnSync(
    "gh",
    [
      "run",
      "list",
      "--commit",
      sha,
      "--json",
      "databaseId,conclusion",
      "--jq",
      '.[] | select(.conclusion == "failure") | .databaseId',
    ],
    { encoding: "utf8" },
  )
    .stdout.trim()
    .split("\n")
    .filter(Boolean);
  return ids
    .map((id) => {
      const raw = spawnSync("gh", ["run", "view", id, "--log-failed"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }).stdout;
      const clean = raw.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
      return `## CI run ${id}\n${clean.slice(-150).join("\n")}`;
    })
    .join("\n");
}

const CHECKS = CONFIG.checks;
const PROJECT =
  process.env.PROJECT ?? process.cwd().split("/").pop() ?? "project";

async function runChecks(
  sandbox: sandcastle.Sandbox,
): Promise<{ ok: boolean; log: string }> {
  let log = "";
  for (const [name, cmd] of CHECKS) {
    const r = await sandbox.exec(
      `(${cmd}) > /tmp/check.log 2>&1; rc=$?; tail -n 150 /tmp/check.log; exit $rc`,
    );
    log += `## ${name} (\`${cmd}\`)\n${r.stdout}\n`;
    if (r.exitCode !== 0) return { ok: false, log };
  }
  return { ok: true, log };
}

if (process.env.DRY_RUN) {
  const issue = nextIssue(new Set());
  console.log(
    issue ? `Next issue: #${issue.number} ${issue.title}` : "No ready issue.",
  );
  process.exit(0);
}

// The token cannot read check rollups. Read the GitHub Actions runs for the PR head commit.
function ciState(url: string): "none" | "pending" | "success" | "failure" {
  const sha = spawnSync(
    "gh",
    ["pr", "view", url, "--json", "headRefOid", "--jq", ".headRefOid"],
    { encoding: "utf8" },
  ).stdout.trim();
  const out = spawnSync(
    "gh",
    ["run", "list", "--commit", sha, "--json", "status,conclusion"],
    { encoding: "utf8" },
  ).stdout;
  let runs: { status: string; conclusion: string }[] = [];
  try {
    runs = JSON.parse(out || "[]");
  } catch {
    return "pending";
  }
  if (runs.length === 0) return "none";
  if (runs.some((r) => r.status !== "completed")) return "pending";
  return runs.every(
    (r) => r.conclusion === "success" || r.conclusion === "skipped",
  )
    ? "success"
    : "failure";
}
async function waitCi(url: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    const st = ciState(url);
    if (st === "success") return true;
    if (st === "failure") return false;
    await sleepUntil(Date.now() + 15_000);
  }
  return false;
}
// ---------------------------------------------------------------------------
// ai-reception policy (2026-11-29):
// - The loop never merges. A PR with green CI gets the label "ready-for-merge"
//   and waits for Tomasz. Its issue stays open, so it still blocks its dependents.
// - Events go to LOOP_WEBHOOK_URL with "Authorization: Bearer LOOP_WEBHOOK_KEY".
//   A failed POST never stops the loop.
// - When no issue is ready, the loop posts loop_idle one time and polls again.
//   When no open Sandcastle issue is left, it posts done and stops.
// ---------------------------------------------------------------------------
const WEBHOOK_URL = process.env.LOOP_WEBHOOK_URL ?? "";
const WEBHOOK_KEY = process.env.LOOP_WEBHOOK_KEY ?? "";
const IDLE_POLL_MINUTES = Number(process.env.IDLE_POLL_MINUTES ?? "10");
type LoopEvent = "pr_opened" | "ci_failed" | "loop_idle" | "loop_crashed" | "done";

async function postEvent(
  event: LoopEvent,
  extra: { issue?: number; pr?: string } = {},
): Promise<void> {
  if (!WEBHOOK_URL || !WEBHOOK_KEY) {
    console.log(`Webhook values are missing. Event ${event} is not sent.`);
    return;
  }
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WEBHOOK_KEY}`,
      },
      body: JSON.stringify({
        source: "sandcastle-loop",
        project: PROJECT,
        event,
        ...extra,
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    console.log(`Event ${event} sent: HTTP ${res.status}.`);
  } catch (e) {
    console.log(`Event ${event} not sent: ${`${e}`.slice(0, 200)}`);
  }
}

function idleStatus(note: string): void {
  const now = new Date().toISOString();
  currentIssue = null;
  saveStatus("idle", note, now, now);
}

function openSandcastleCount(): number {
  return JSON.parse(
    sh("gh", [
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      LABEL,
      "--limit",
      "100",
      "--json",
      "number",
    ]),
  ).length;
}

function markWaiting(url: string, issueNumber: number, comment: boolean): void {
  spawnSync("gh", ["pr", "edit", url, "--add-label", "ready-for-merge"], {
    stdio: "inherit",
  });
  if (comment)
    sh("gh", [
      "pr",
      "comment",
      url,
      "--body",
      "Sandcastle finished the local checks, the independent review and all CI checks are green. Label: ready-for-merge. The loop does not merge. Tomasz gives the OK and does a squash merge.",
    ]);
  console.log(`PR ${url} for #${issueNumber} waits for Tomasz.`);
}

// waiting: PR is green and waits for Tomasz. failed: the loop cannot finish it.
// Both sets are skipped, but their issues stay open and still block dependents.
const waiting = new Set<number>();
const failed = new Set<number>();

// ---------------------------------------------------------------------------
// Keep PR branches up to date with BASE_BRANCH (2026-11-27). PR #21 was opened from an old
// main, had a conflict, and GitHub Actions did not run at all. Main is protected with strict
// required checks, so a PR that is behind cannot merge either.
// ---------------------------------------------------------------------------
type MergeState = "BEHIND" | "DIRTY" | "CLEAN" | "BLOCKED" | "UNSTABLE" | "UNKNOWN" | string;

function prMergeState(url: string): MergeState {
  // GitHub computes the state lazily. UNKNOWN can stay for some seconds after a push.
  for (let i = 0; i < 6; i++) {
    const r = spawnSync(
      "gh",
      ["pr", "view", url, "--json", "mergeStateStatus", "--jq", ".mergeStateStatus"],
      { encoding: "utf8" },
    );
    const st = (r.stdout ?? "").trim();
    if (st && st !== "UNKNOWN") return st;
    spawnSync("sleep", ["5"]);
  }
  return "UNKNOWN";
}

// Merge origin/BASE_BRANCH into the sandbox branch. A conflict goes to the merge-resolver agent.
async function syncWithBase(
  sandbox: sandcastle.Sandbox,
  args: Record<string, string>,
): Promise<"same" | "merged" | "failed"> {
  sh("git", ["fetch", "origin", BASE_BRANCH]);
  const wt = sandbox.worktreePath;
  const base = `origin/${BASE_BRANCH}`;
  const upToDate = () =>
    spawnSync("git", ["-C", wt, "merge-base", "--is-ancestor", base, "HEAD"]).status === 0;
  if (upToDate()) return "same";
  const m = spawnSync(
    "git",
    ["-C", wt, "-c", "user.name=Sandcastle loop", "-c", "user.email=sandcastle@localhost",
      "merge", "--no-edit", "-m", `RALPH: #${args.ISSUE} merge ${base}`, base],
    { encoding: "utf8" },
  );
  if (m.status === 0) {
    console.log(`Merged ${base} into ${args.BRANCH} without a conflict.`);
    await sandbox.exec(`${CONFIG.setup} || true`); // dependencies can change with the merge
    return "merged";
  }
  const conflicts = spawnSync("git", ["-C", wt, "diff", "--name-only", "--diff-filter=U"], {
    encoding: "utf8",
  }).stdout.trim();
  spawnSync("git", ["-C", wt, "merge", "--abort"]);
  console.log(`Merge conflict with ${base} in: ${conflicts.replace(/\n/g, ", ")}. Run the merge-resolver.`);
  await runPhase(sandbox, {
    name: "merge-resolver",
    maxIterations: 1,
    promptFile: "./.sandcastle/merge-prompt.md",
    promptArgs: { ...args, BASE: base, CONFLICTS: conflicts },
  });
  if (!upToDate()) return "failed";
  await sandbox.exec(`${CONFIG.setup} || true`);
  return "merged";
}

// Run the local checks; the fixer gets the log. True when all checks pass.
async function checkAndFix(
  sandbox: sandcastle.Sandbox,
  args: Record<string, string>,
): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
    const result = await runChecks(sandbox);
    if (result.ok) return true;
    console.log(`Checks failed for #${args.ISSUE} (attempt ${attempt}).`);
    if (attempt === MAX_FIX_ATTEMPTS) break;
    await runPhase(sandbox, {
      name: `fixer-${attempt + 1}`,
      maxIterations: 1,
      promptFile: "./.sandcastle/fix-prompt.md",
      promptArgs: { ...args, CHECK_LOG: result.log.slice(-12000) },
      checkLog: result.log.slice(-12000),
    });
  }
  return false;
}

// Bring an open PR up to date. BEHIND: GitHub "Update branch" (a new head commit, so CI runs).
// DIRTY: merge in a sandbox (merge-resolver on a conflict), run the checks, push.
// Returns false only when the branch cannot be brought up to date.
async function refreshPr(url: string, branch: string, issueNumber: number): Promise<boolean> {
  const st = prMergeState(url);
  if (st === "BEHIND") {
    const r = spawnSync("gh", ["pr", "update-branch", url], { stdio: "inherit" });
    if (r.status === 0) {
      console.log(`Updated ${url} with ${BASE_BRANCH}.`);
      return true;
    }
  } else if (st !== "DIRTY") {
    return true;
  }
  console.log(`${url} has a conflict with ${BASE_BRANCH} (state ${st}). Merge in a sandbox.`);
  const args = { PROJECT, ISSUE: String(issueNumber), BRANCH: branch };
  spawnSync("git", ["fetch", "origin", branch]);
  spawnSync("git", ["branch", "-f", branch, `origin/${branch}`]);
  const box = await sandcastle.createSandbox({
    branch,
    baseBranch: `origin/${BASE_BRANCH}`,
    sandbox: podman(),
    hooks,
  });
  let ok = false;
  try {
    ok = (await syncWithBase(box, args)) !== "failed" && (await checkAndFix(box, args));
  } finally {
    await box.close();
  }
  if (ok) sh("git", ["push", "origin", `${branch}:${branch}`]);
  return ok;
}

// Waiting PRs go behind when another PR merges. Update them, so that they stay mergeable.
// A conflicting PR leaves the waiting set; the main loop resumes it and calls refreshPr.
function refreshWaitingPrs(): void {
  const prs: { url: string; headRefName: string }[] = JSON.parse(
    sh("gh", ["pr", "list", "--state", "open", "--json", "url,headRefName"]),
  );
  for (const p of prs) {
    const n = Number(/^sandcastle\/issue-(\d+)-/.exec(p.headRefName)?.[1]);
    if (!n || !waiting.has(n)) continue;
    const st = prMergeState(p.url);
    if (st === "BEHIND") {
      spawnSync("gh", ["pr", "update-branch", p.url], { stdio: "inherit" });
      waiting.delete(n); // resume it: wait for the new CI run
    } else if (st === "DIRTY") {
      waiting.delete(n);
    }
  }
}

async function waitCiWithFixes(
  url: string,
  branch: string,
  issueNumber: number,
): Promise<boolean> {
  const args = { PROJECT, ISSUE: String(issueNumber), BRANCH: branch };
  for (let attempt = 0; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
    // A PR with a conflict gets no CI run at all. Resolve it first.
    if (!(await refreshPr(url, branch, issueNumber))) return false;
    if (await waitCi(url)) return true;
    if (attempt === MAX_FIX_ATTEMPTS) break;
    console.log(`CI failed for ${url}. Fixer attempt ${attempt + 1}.`);
    spawnSync("git", ["fetch", "origin", branch]);
    spawnSync("git", ["branch", "-f", branch, `origin/${branch}`]);
    const fixBox = await sandcastle.createSandbox({
      branch,
      baseBranch: `origin/${BASE_BRANCH}`,
      sandbox: podman(),
      hooks,
    });
    try {
      await runPhase(fixBox, {
        name: `ci-fixer-${attempt + 1}`,
        maxIterations: 1,
        promptFile: "./.sandcastle/fix-prompt.md",
        promptArgs: { ...args, CHECK_LOG: failedCiLog(url).slice(-12000) },
      });
    } finally {
      await fixBox.close();
    }
    sh("git", ["push", "-f", "origin", branch]);
  }
  return false;
}

async function giveUp(issueNumber: number, text: string, pr?: string) {
  failed.add(issueNumber);
  spawnSync("gh", ["issue", "comment", String(issueNumber), "--body", text], {
    stdio: "inherit",
  });
  await postEvent("ci_failed", { issue: issueNumber, ...(pr ? { pr } : {}) });
}

async function mainLoop(): Promise<void> {
  console.log(`Coder: ${LABELS[0]}. Review: ${REVIEW_AGENT === "claude" ? `Claude Code (${REVIEW_MODEL}), fallback Cursor CLI (${REVIEW_CURSOR_MODELS.join(" -> ")})` : `Cursor CLI (${REVIEW_CURSOR_MODELS.join(" -> ")})`}.`);
  console.log(`Review model: ${REVIEW_MODEL}`);
  console.log(`Base branch: ${BASE_BRANCH}`);
  console.log(`AUTO_MERGE is ignored: this loop never merges.`);
  let idlePosted = false;
  let iteration = 0;
  while (iteration < MAX_ITERATIONS) {
    sh("git", ["fetch", "origin", BASE_BRANCH]);
    sh("git", ["checkout", "--detach", `origin/${BASE_BRANCH}`]);
    refreshWaitingPrs();
    const skip = new Set<number>([...waiting, ...failed]);
    // nextIssue() treats numbers in its argument as closed. Pass an empty set, filter here,
    // so that waiting and failed issues still block their dependents.
    const issue = nextIssueSkipping(skip);
    if (!issue) {
      if (openSandcastleCount() === 0) {
        console.log("No open Sandcastle issue. Done.");
        await postEvent("done");
        return;
      }
      if (!idlePosted) {
        console.log(
          `No ready issue. Waiting PRs: ${[...waiting].join(",") || "none"}. Failed: ${[...failed].join(",") || "none"}.`,
        );
        await postEvent("loop_idle");
        idlePosted = true;
      }
      // Tomasz can merge a PR or close an issue at any time. Forget the sets and look again.
      waiting.clear();
      idleStatus(`no ready issue; poll every ${IDLE_POLL_MINUTES} min`);
      await sleepUntil(Date.now() + IDLE_POLL_MINUTES * 60_000);
      // failed issues stay failed until a restart of the loop.
      continue;
    }
    idlePosted = false;
    iteration++;
    console.log(
      `\n=== Iteration ${iteration}/${MAX_ITERATIONS}: issue #${issue.number} ${issue.title} ===\n`,
    );
    currentIssue = issue.number;

    const existing = JSON.parse(
      sh("gh", ["pr", "list", "--state", "open", "--json", "url,headRefName"]),
    ).find((p: { headRefName: string }) =>
      p.headRefName.startsWith(`sandcastle/issue-${issue.number}-`),
    );
    const branch: string =
      existing?.headRefName ?? `sandcastle/issue-${issue.number}-${Date.now()}`;
    const args = { PROJECT, ISSUE: String(issue.number), BRANCH: branch };

    if (existing) {
      console.log(`Resume the open PR ${existing.url}.`);
      const st = prMergeState(existing.url);
      if (ciState(existing.url) === "success" && st !== "BEHIND" && st !== "DIRTY") {
        waiting.add(issue.number);
        markWaiting(existing.url, issue.number, false);
        continue;
      }
      if (await waitCiWithFixes(existing.url, branch, issue.number)) {
        waiting.add(issue.number);
        markWaiting(existing.url, issue.number, true);
      } else {
        await giveUp(
          issue.number,
          `Sandcastle stopped work on this issue. CI fails after ${MAX_FIX_ATTEMPTS} fix attempts. PR: ${existing.url}`,
          existing.url,
        );
      }
      continue;
    }

    let passed = false;
    let commits = 0;
    const sandbox = await sandcastle.createSandbox({
      branch,
      baseBranch: `origin/${BASE_BRANCH}`,
      sandbox: podman(),
      hooks,
    });
    try {
      const implement = await runPhase(sandbox, {
        name: "implementer",
        maxIterations: 1,
        promptFile: "./.sandcastle/implement-prompt.md",
        promptArgs: args,
      });
      commits = implement.commits.length;
      if (commits) {
        await runPhase(sandbox, {
          name: "reviewer",
          maxIterations: 1,
          promptFile: "./.sandcastle/review-prompt.md",
          promptArgs: args,
        });
        passed = await checkAndFix(sandbox, args);
        // Bring the branch up to date with BASE_BRANCH before the push, so that the PR has no
        // conflict and CI runs. After a merge, run the checks again.
        if (passed) {
          const sync = await syncWithBase(sandbox, args);
          if (sync === "failed") passed = false;
          else if (sync === "merged") passed = await checkAndFix(sandbox, args);
        }
      }
    } finally {
      await sandbox.close();
    }

    if (!commits) {
      await giveUp(
        issue.number,
        "Sandcastle stopped work on this issue. The implementer made no commit. Read the issue comments for the reason.",
      );
      continue;
    }
    if (!passed) {
      sh("git", ["push", "-f", "origin", branch]);
      await giveUp(
        issue.number,
        `Sandcastle stopped work on this issue. The local checks fail after ${MAX_FIX_ATTEMPTS} fix attempts. Branch: \`${branch}\`.`,
      );
      continue;
    }

    sh("git", ["push", "-f", "origin", branch]);
    const url = sh("gh", [
      "pr",
      "create",
      "--base",
      BASE_BRANCH,
      "--head",
      branch,
      "--title",
      `#${issue.number}: ${issue.title}`,
      "--body",
      `This PR implements #${issue.number}.\n\n${withVerification(sh("git", ["log", "--reverse", "--format=%B", `origin/${BASE_BRANCH}..${branch}`]))}\n\nThe local checks pass: ${CHECK_NAMES}.\n\nThe loop does not merge. Tomasz gives the OK.\n\nCloses #${issue.number}`,
    ]);
    console.log(`Opened ${url}.`);
    await postEvent("pr_opened", { issue: issue.number, pr: url });
    if (await waitCiWithFixes(url, branch, issue.number)) {
      waiting.add(issue.number);
      markWaiting(url, issue.number, true);
    } else {
      await giveUp(
        issue.number,
        `Sandcastle stopped work on this issue. CI fails after ${MAX_FIX_ATTEMPTS} fix attempts. PR: ${url}`,
        url,
      );
    }
  }
  console.log(`MAX_ITERATIONS (${MAX_ITERATIONS}) reached. Stopping.`);
  await postEvent("loop_idle");
}

function nextIssueSkipping(skip: Set<number>): Issue | undefined {
  const saved = [...SKIP];
  for (const n of skip) SKIP.add(n);
  try {
    return nextIssue(new Set());
  } finally {
    SKIP.clear();
    for (const n of saved) SKIP.add(n);
  }
}

try {
  await mainLoop();
} catch (e) {
  console.log(`Loop crashed: ${`${e}`.slice(0, 500)}`);
  await postEvent("loop_crashed", currentIssue ? { issue: currentIssue } : {});
  process.exitCode = 1;
}
