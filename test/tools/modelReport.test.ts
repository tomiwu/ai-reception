import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { buildShadowReport } from "../../src/core/shadowMetrics.ts";
import { readShadowRecords } from "../../src/label/ShadowStore.ts";
import { parseModelReportArgs, runModelReport } from "../../src/tools/modelReport.ts";

describe("model-report command", () => {
  it("returns expected metrics for a temp data folder", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "model-report-"));
    const dayDir = join(dataDir, "2026-12-01");
    await mkdir(dayDir, { recursive: true });
    const line = {
      frameId: "1",
      at: 1,
      receptionState: "GUEST_WAITING",
      llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
      local: [{ zone: "guest", persons: 1, confidence: 0.8, model: "local" }],
      agree: { guest: true },
      periodicSample: false,
      personFilterSkip: false,
    };
    await writeFile(join(dayDir, "shadow.jsonl"), `${JSON.stringify(line)}\n`);
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [
            "src/tools/modelReport.ts",
            "--data",
            dataDir,
            "--from",
            "2026-12-01",
            "--to",
            "2026-12-01",
          ],
          {
            env: {
              PATH: process.env.PATH ?? "",
              AI_RECEPTION_DAHUA_URL: "http://192.0.2.10",
              AI_RECEPTION_DAHUA_USER: "service",
              AI_RECEPTION_DAHUA_PASSWORD: "example-password",
              AI_RECEPTION_TELEGRAM_BOT_TOKEN: "123456:example-token",
              AI_RECEPTION_TELEGRAM_CHAT_ID: "111111111",
              AI_RECEPTION_GUEST_ZONE: "rect:0,0,1,1",
              AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
              AI_RECEPTION_DATA_DIR: dataDir,
            },
            timeout: 10_000,
          },
          (error, stdout, stderr) => {
            resolve({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr });
          },
        );
      },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("shadow_frames 1");
    expect(result.stdout).toContain("GUEST_WAITING");
    expect(result.stdout).toContain("guest_waiting_guest_recall_1+ 1.0000");
    expect(result.stdout).toContain('"frames":1');
    expect(result.stdout).toContain('"matrix"');
    expect(result.stdout).not.toContain("example-gemini-key");
    expect(result.stdout).not.toContain("example-password");
    expect(result.stdout).not.toContain("123456:example-token");
  });

  it("rejects a bad day argument", () => {
    expect(parseModelReportArgs(["--data", "dir", "--from", "2026-02-31"])).toBe("bad --from date");
    expect(parseModelReportArgs(["--data", "dir", "--to", "nope"])).toBe("bad --to date");
  });

  it.effect("writes the report file and uses a merged human label", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "model-report-write-")));
      const dayDir = join(dataDir, "2026-12-02");
      yield* Effect.promise(() => mkdir(dayDir, { recursive: true }));
      const shadow = (frameId: string, localPersons: number) => ({
        frameId,
        at: 1,
        receptionState: "GUEST_WAITING",
        llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: localPersons, confidence: 0.8, model: "local" }],
        agree: { guest: localPersons === 1 },
        periodicSample: false,
        personFilterSkip: false,
      });
      const human = {
        frameId: "2",
        zone: "guest",
        verdict: "wrong",
        persons: 0,
        by: "owner",
        source: "human_explicit",
        channel: "telegram",
        at: 2,
      };
      yield* Effect.promise(async () => {
        await writeFile(
          join(dayDir, "shadow.jsonl"),
          `${JSON.stringify(shadow("1", 1))}\n${JSON.stringify(shadow("2", 0))}\n`,
        );
        await writeFile(join(dayDir, "human.jsonl"), `${JSON.stringify(human)}\n`);
      });
      yield* TestClock.setTime(Date.UTC(2026, 11, 2));
      const records = yield* readShadowRecords(dataDir, "2026-12-02", "2026-12-02");
      const joined = buildShadowReport(records);
      // Frame 2 is empty after the human label, so only frame 1 counts. Recall is 1.
      expect(joined.guestWaitingOccupiedRecall).toBe(1);
      yield* runModelReport({
        dataDir,
        fromDay: "2026-12-02",
        toDay: "2026-12-02",
        write: true,
      });
      const text = yield* Effect.promise(() =>
        readFile(join(dataDir, "reports", "shadow-2026-12-02.json"), "utf8"),
      );
      expect(text).toContain('"frames": 2');
      expect(text).not.toContain("example-gemini-key");
      const logged = (yield* TestConsole.logLines).join("\n");
      expect(logged).toContain("guest_waiting_guest_recall_1+ 1.0000");
      expect(logged).toContain('"matrix"');
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});
