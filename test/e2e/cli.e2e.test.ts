import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeDahua } from "../frames/fakeDahuaServer.ts";
import { startFakeGeminiServer } from "../label/fakeGeminiServer.ts";

type RunResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

// Runs a source entry file with Node type stripping, as `npm run live` and `npm run probe` do.
const runSource = (
  file: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [file, ...args],
      { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 10_000 },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr });
      },
    );
  });

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe("entry commands", () => {
  it("main exits with code 1 and names the missing settings", async () => {
    const result = await runSource("src/main.ts", [], {});

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Invalid settings:");
    expect(result.stderr).toContain("AI_RECEPTION_DAHUA_URL");
    expect(result.stderr).toContain("AI_RECEPTION_TELEGRAM_BOT_TOKEN");
  });

  it("probe writes the frame and one crop for each zone, and prints one label call", async () => {
    const jpeg = new Uint8Array(
      await sharp({
        create: { width: 120, height: 80, channels: 3, background: { r: 90, g: 90, b: 90 } },
      })
        .jpeg()
        .toBuffer(),
    );
    const dahua = await startFakeDahua({
      password: "example-password",
      user: "service",
      channel: 1,
      jpeg,
    });
    const gemini = await startFakeGeminiServer();
    const outDir = await mkdtemp(join(tmpdir(), "probe-"));
    cleanups.push(
      () => dahua.close(),
      () => gemini.close(),
      () => rm(outDir, { recursive: true, force: true }),
    );
    const zones = [
      { zone: "guest", persons: 1, confidence: 0.9 },
      { zone: "staff", persons: 0, confidence: 0.8 },
    ];
    gemini.setScripts([
      {
        kind: "json",
        status: 200,
        body: {
          candidates: [{ content: { parts: [{ text: JSON.stringify({ zones }) }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
        },
      },
    ]);

    const result = await runSource("src/probe.ts", [outDir, "--label"], {
      AI_RECEPTION_DAHUA_URL: dahua.baseUrl,
      AI_RECEPTION_DAHUA_USER: "service",
      AI_RECEPTION_DAHUA_PASSWORD: "example-password",
      AI_RECEPTION_TELEGRAM_BOT_TOKEN: "123456:example-token",
      AI_RECEPTION_TELEGRAM_CHAT_ID: "111111111",
      AI_RECEPTION_GUEST_ZONE: "rect:0.5,0.5,0.5,0.5",
      AI_RECEPTION_STAFF_ZONE: "rect:0,0,0.5,0.5",
      AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
      AI_RECEPTION_GEMINI_BASE_URL: gemini.baseUrl,
      // CI has no face model. test/app/probe.test.ts covers the blur step.
      AI_RECEPTION_FACE_BLUR: "off",
    });

    expect(result.stderr).not.toContain("example-password");
    expect(result.code).toBe(0);
    expect((await readdir(outDir)).sort()).toEqual([
      "crop-guest.jpg",
      "crop-staff.jpg",
      "frame.jpg",
    ]);
    const printed = JSON.parse(result.stdout) as {
      labels: Array<{ zone: string; persons: number }>;
      tokens: { calls: number; promptTokens: number; candidateTokens: number };
    };
    expect(printed.labels.map(({ zone, persons }) => ({ zone, persons }))).toEqual([
      { zone: "guest", persons: 1 },
      { zone: "staff", persons: 0 },
    ]);
    expect(printed.tokens).toEqual({ calls: 1, promptTokens: 100, candidateTokens: 20 });
    expect(gemini.requests).toHaveLength(1);
  }, 15_000);
});
