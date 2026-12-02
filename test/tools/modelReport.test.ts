import { execFile } from "node:child_process";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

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
  });
});
