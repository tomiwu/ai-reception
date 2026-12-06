import { mkdir, readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { SettingsConfig, type Settings } from "../../src/config/Config.ts";
import {
  LiveOperatorSettings,
  LiveOperatorSettingsLive,
} from "../../src/config/LiveOperatorSettings.ts";
import {
  makeOperatorSettingsStore,
  OperatorSettingsStore,
  OperatorSettingsStoreLive,
} from "../../src/config/OperatorSettingsStore.ts";
import { LIVE_ALERT_EVALUATOR_DECISION1 } from "../../src/core/operatorSettings.ts";
import {
  baseSettings as testWebSettings,
  payloadFromSnapshot,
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
        yield* Effect.promise(() =>
          mkdir(join(dir, "operator-settings/versions"), { recursive: true }),
        );
        const live = yield* LiveOperatorSettings;
        const before = yield* live.snapshot();
        yield* storeSvc.saveNewVersion({
          settings: { ...payloadFromSnapshot(before), thresholds: { noulYesMin: 0.61 } },
          kind: "save",
          note: "external",
        });
        yield* live.reloadFromStore();
        const after = yield* live.snapshot();
        expect(after.thresholds?.noulYesMin).toBe(0.61);
      }).pipe(Effect.provide(liveLayer));
    }),
  );
});
