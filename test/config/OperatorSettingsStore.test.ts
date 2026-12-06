import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  LiveOperatorSettings,
  LiveOperatorSettingsLive,
} from "../../src/config/LiveOperatorSettings.ts";
import {
  makeOperatorSettingsStore,
  OperatorSettingsStore,
} from "../../src/config/OperatorSettingsStore.ts";
import { LIVE_ALERT_EVALUATOR_DECISION1 } from "../../src/core/operatorSettings.ts";
import {
  payloadFromSnapshot,
  baseSettings as testWebSettings,
} from "../web/dashboardSettingsTestUtil.ts";

const withDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "operator-settings-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const settingsLayer = (dir: string, extra: Partial<Settings> = {}) =>
  Layer.succeed(SettingsConfig, { ...testWebSettings, dataDir: dir, labelStore: "off", ...extra });

describe("operator settings store", () => {
  it.effect("save creates a version and rollback copies a previous live state", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(Layer.provide(settingsLayer(dir)));
      return Effect.gen(function* () {
        yield* TestClock.setTime(new Date("2026-01-01T00:00:00Z").getTime());
        const live = yield* LiveOperatorSettings;
        const first = yield* live.snapshot();
        yield* live.applySave({
          settings: {
            ...payloadFromSnapshot(first),
            liveAlertEvaluator: LIVE_ALERT_EVALUATOR_DECISION1,
          },
          note: "switch evaluator",
        });
        const afterSave = yield* live.snapshot();
        expect(afterSave.liveAlertEvaluator).toBe(LIVE_ALERT_EVALUATOR_DECISION1);
        yield* live.applyRollback({ versionId: first.liveVersionId, note: "undo" });
        const afterRollback = yield* live.snapshot();
        expect(afterRollback.liveAlertEvaluator).toBe("flash_lite");
        const versions = yield* live.listVersions();
        expect(versions.length).toBeGreaterThanOrEqual(3);
        expect(versions.some((version) => version.kind === "rollback")).toBe(true);
        const liveJson = yield* Effect.promise(() =>
          readFile(join(dir, "operator-settings/live.json"), "utf8"),
        );
        expect(liveJson).toContain("versionId");
      }).pipe(Effect.provide(liveLayer));
    }),
  );

  it.effect("reload after external save is visible without restart", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(
        Layer.provide(Layer.effect(OperatorSettingsStore, makeOperatorSettingsStore(dir))),
        Layer.provide(settingsLayer(dir)),
      );
      return Effect.gen(function* () {
        yield* TestClock.setTime(new Date("2026-01-02T00:00:00Z").getTime());
        const storeSvc = yield* makeOperatorSettingsStore(dir);
        const live = yield* LiveOperatorSettings;
        const before = yield* live.snapshot();
        yield* storeSvc.saveNewVersion({
          settings: { ...payloadFromSnapshot(before), thresholds: { noulYesMin: 0.61 } },
          kind: "save",
          note: "external",
        });
        yield* live.reloadFromStore();
        const after = yield* live.snapshot();
        expect(after.thresholds.noulYesMin).toBe(0.61);
      }).pipe(Effect.provide(liveLayer));
    }),
  );
});

describe("operator settings store files", () => {
  it.effect("the first version takes the env Decision 1 question list", () =>
    withDir((dir) => {
      const questions = [
        { id: "custom_gate", text: "Is a guest at the desk?", enabled: true, role: "alert_gate" },
      ] as const;
      const liveLayer = LiveOperatorSettingsLive.pipe(
        Layer.provide(settingsLayer(dir, { decision1Questions: questions })),
      );
      return Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const view = yield* live.snapshot();
        expect(view.decision1Questions.map((question) => question.id)).toEqual(["custom_gate"]);
        expect((yield* live.listVersions())[0]?.note).toBe("initial");
      }).pipe(Effect.provide(liveLayer));
    }),
  );

  it.effect("a failed reload gives a typed error and keeps the live snapshot", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(Layer.provide(settingsLayer(dir)));
      return Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const before = yield* live.snapshot();
        yield* Effect.promise(() =>
          writeFile(
            join(dir, "operator-settings/versions", `${before.liveVersionId}.json`),
            "{not json",
          ),
        );
        expect((yield* Effect.flip(live.reloadFromStore())).reason).toBe("invalid_version");
        expect((yield* Effect.flip(live.listVersions())).reason).toBe("invalid_version");
        expect(yield* live.snapshot()).toEqual(before);
      }).pipe(Effect.provide(liveLayer));
    }),
  );

  it.effect("a read error does not replace the live pointer", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(Layer.provide(settingsLayer(dir)));
      return Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const before = yield* live.snapshot();
        const versionsDir = join(dir, "operator-settings/versions");
        const liveFile = join(dir, "operator-settings/live.json");
        const namesBefore = yield* Effect.promise(() => readdir(versionsDir));
        yield* Effect.promise(() => chmod(liveFile, 0));
        expect((yield* Effect.flip(live.reloadFromStore())).reason).toBe("read_failed");
        yield* Effect.promise(() => chmod(liveFile, 0o644));
        expect(yield* Effect.promise(() => readdir(versionsDir))).toEqual(namesBefore);
        const text = yield* Effect.promise(() => readFile(liveFile, "utf8"));
        expect(text).toContain(before.liveVersionId);
        expect(yield* live.snapshot()).toEqual(before);
      }).pipe(Effect.provide(liveLayer));
    }),
  );

  it.effect("a live pointer that is not a version id is rejected", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(Layer.provide(settingsLayer(dir)));
      return Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const before = yield* live.snapshot();
        yield* Effect.promise(() =>
          writeFile(
            join(dir, "operator-settings/live.json"),
            `${JSON.stringify({ versionId: "../secret" })}\n`,
          ),
        );
        expect((yield* Effect.flip(live.reloadFromStore())).reason).toBe("invalid_live_pointer");
        expect(yield* live.snapshot()).toEqual(before);
        expect((yield* live.listVersions()).map((version) => version.id)).toEqual([
          before.liveVersionId,
        ]);
      }).pipe(Effect.provide(liveLayer));
    }),
  );

  it.effect("parallel saves keep the snapshot on the live pointer", () =>
    withDir((dir) => {
      const liveLayer = LiveOperatorSettingsLive.pipe(Layer.provide(settingsLayer(dir)));
      return Effect.gen(function* () {
        yield* TestClock.setTime(new Date("2026-01-03T00:00:00Z").getTime());
        const live = yield* LiveOperatorSettings;
        const first = payloadFromSnapshot(yield* live.snapshot());
        yield* Effect.all(
          [
            live.applySave({
              settings: { ...first, thresholds: { noulYesMin: 0.2 } },
              note: "a",
            }),
            live.applySave({
              settings: { ...first, thresholds: { noulYesMin: 0.8 } },
              note: "b",
            }),
          ],
          { concurrency: "unbounded" },
        );
        const after = yield* live.snapshot();
        const pointer: unknown = JSON.parse(
          yield* Effect.promise(() => readFile(join(dir, "operator-settings/live.json"), "utf8")),
        );
        expect(pointer).toEqual({ versionId: after.liveVersionId });
        const versions = yield* live.listVersions();
        expect(
          versions.find((version) => version.id === after.liveVersionId)?.settings.thresholds
            .noulYesMin,
        ).toBe(after.thresholds.noulYesMin);
      }).pipe(Effect.provide(liveLayer));
    }),
  );
});
