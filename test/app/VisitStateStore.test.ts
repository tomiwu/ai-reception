import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeVisitStateStore } from "../../src/app/VisitStateStore.ts";
import { resumeOpenVisit, type VisitState } from "../../src/core/visit.ts";

const open = {
  visitId: "visit-10000",
  startedAt: 10_000,
  lastGuestSeenAt: 60_000,
  remindersSent: 1,
  acknowledged: false,
  firstAlertSent: true,
  firstAlertAt: 10_000,
  cameraStale: false,
  reminderNotBefore: undefined,
} as const;

// Runs the effect and returns its value and the messages of the warnings.
const runLogged = async <A>(effect: Effect.Effect<A>) => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make<unknown, void>((options) => {
    if (options.logLevel === "Warn") {
      warnings.push(options.message);
    }
  });
  const value = await Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([logger]))));
  return { value, warnings: JSON.stringify(warnings) };
};

describe("VisitStateStore", () => {
  let dir = "";
  let path = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "visit-state-"));
    path = join(dir, "data", "visit-state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the open visit atomically and a new store resumes it after a restart", async () => {
    const waiting: VisitState = { _tag: "Waiting", ...open };
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeVisitStateStore(path);
        yield* store.setTelegramMessages([{ messageId: 4242, hasPhoto: true }]);
        yield* store.saveState(waiting);
      }),
    );
    expect(await readdir(join(dir, "data"))).toEqual(["visit-state.json"]);
    const text = await readFile(path, "utf8");
    expect(JSON.parse(text)).toMatchObject({ stateTag: "waiting", visitId: "visit-10000" });

    const { value, warnings } = await runLogged(
      Effect.flatMap(makeVisitStateStore(path), (store) =>
        Effect.all([store.load(), store.telegramMessages()]),
      ),
    );
    expect(value).toEqual([
      {
        state: resumeOpenVisit(open),
        telegramMessages: [{ messageId: 4242, hasPhoto: true }],
      },
      [{ messageId: 4242, hasPhoto: true }],
    ]);
    expect(warnings).toBe("[]");
  });

  it("gives one warning and no state for a bad file", async () => {
    await Effect.runPromise(
      Effect.flatMap(makeVisitStateStore(path), (store) => store.saveState({ _tag: "Idle" })),
    );
    await writeFile(path, '{"stateTag":"waiting"}', "utf8");
    const { value, warnings } = await runLogged(
      Effect.flatMap(makeVisitStateStore(path), (store) => store.load()),
    );
    expect(value).toBeUndefined();
    expect(warnings).toContain('"reason":"invalid"');
  });

  it("gives one warning and no state for a missing file", async () => {
    const { value, warnings } = await runLogged(
      Effect.flatMap(makeVisitStateStore(path), (store) => store.load()),
    );
    expect(value).toBeUndefined();
    expect(warnings).toContain('"reason":"missing"');
  });

  it("gives a warning and continues when the file cannot be written", async () => {
    // The data directory is a file, thus the write fails.
    await writeFile(join(dir, "data"), "", "utf8");
    const { warnings } = await runLogged(
      Effect.flatMap(makeVisitStateStore(path), (store) => store.saveState({ _tag: "Idle" })),
    );
    expect(warnings).toContain("visit_state_write_failed");
  });
});
