import { Context, Data, Effect, Layer, Ref } from "effect";
import {
  defaultOperatorSettingsPayload,
  flashLitePromptVersionId,
  type OperatorSettingsPayload,
  type OperatorSettingsVersion,
} from "../core/operatorSettings.ts";
import { SettingsConfig } from "./Config.ts";
import {
  OperatorSettingsStore,
  OperatorSettingsStoreError,
  OperatorSettingsStoreLive,
} from "./OperatorSettingsStore.ts";

export class LiveOperatorSettingsReloadError extends Data.TaggedError(
  "LiveOperatorSettingsReloadError",
)<{
  readonly reason: string;
}> {}

export type OperatorSettingsView = OperatorSettingsPayload & {
  readonly flashLitePromptVersionId: string;
  readonly liveVersionId: string;
};

export class LiveOperatorSettings extends Context.Service<
  LiveOperatorSettings,
  {
    readonly snapshot: () => Effect.Effect<OperatorSettingsView>;
    readonly listVersions: () => Effect.Effect<
      ReadonlyArray<OperatorSettingsVersion>,
      OperatorSettingsStoreError
    >;
    readonly applySave: (input: {
      readonly settings: OperatorSettingsPayload;
      readonly note?: string;
    }) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
    readonly applyRollback: (input: {
      readonly versionId: string;
      readonly note?: string;
    }) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
    readonly reloadFromStore: () => Effect.Effect<void, LiveOperatorSettingsReloadError>;
  }
>()("LiveOperatorSettings") {}

const toView = (version: OperatorSettingsVersion): OperatorSettingsView => ({
  ...version.settings,
  flashLitePromptVersionId: flashLitePromptVersionId(version.settings.flashLitePrompt ?? ""),
  liveVersionId: version.id,
});

export const makeLiveOperatorSettings = (
  store: OperatorSettingsStore["Service"],
  ref: Ref.Ref<OperatorSettingsView>,
) => {
  const reloadFromStore = () =>
    store.loadLive().pipe(
      Effect.flatMap((version) => Ref.set(ref, toView(version))),
      Effect.mapError((error) => new LiveOperatorSettingsReloadError({ reason: error.reason })),
    );

  const snapshot = () => Ref.get(ref);

  const listVersions = () => store.listVersions();

  const applySave = (input: { settings: OperatorSettingsPayload; note?: string }) =>
    Effect.gen(function* () {
      const version = yield* store.saveNewVersion({
        settings: input.settings,
        kind: "save",
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      const view = toView(version);
      yield* Ref.set(ref, view);
      return version;
    });

  const applyRollback = (input: { versionId: string; note?: string }) =>
    Effect.gen(function* () {
      const versions = yield* store.listVersions();
      const target = versions.find((version) => version.id === input.versionId);
      if (target === undefined) {
        return yield* Effect.fail(new OperatorSettingsStoreError({ reason: "version_not_found" }));
      }
      const version = yield* store.saveNewVersion({
        settings: target.settings,
        kind: "rollback",
        rollbackFrom: input.versionId,
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      yield* Ref.set(ref, toView(version));
      return version;
    });

  return { snapshot, listVersions, applySave, applyRollback, reloadFromStore };
};

export const LiveOperatorSettingsLive = Layer.effect(
  LiveOperatorSettings,
  Effect.gen(function* () {
    const store = yield* OperatorSettingsStore;
    const initial = yield* store.loadLive();
    const ref = yield* Ref.make(toView(initial));
    return makeLiveOperatorSettings(store, ref);
  }),
).pipe(Layer.provide(OperatorSettingsStoreLive));

const memoryLiveOperatorSettings = (settings: OperatorSettingsPayload) =>
  Effect.gen(function* () {
    const initial = {
      id: "test000000",
      createdAt: 0,
      kind: "save" as const,
      settings,
    };
    const ref = yield* Ref.make(toView(initial));
    const store: OperatorSettingsStore["Service"] = {
      loadLive: () => Effect.succeed(initial),
      listVersions: () => Effect.succeed([initial]),
      saveNewVersion: () => Effect.die("not_implemented"),
    };
    return makeLiveOperatorSettings(store, ref);
  });

// Fixed operator settings for unit tests that do not use the file store.
export const LiveOperatorSettingsTest = Layer.effect(
  LiveOperatorSettings,
  memoryLiveOperatorSettings(defaultOperatorSettingsPayload()),
);

// Uses `AI_RECEPTION_DECISION1_QUESTIONS_JSON` from the test settings layer when set.
export const LiveOperatorSettingsFromConfig = Layer.effect(
  LiveOperatorSettings,
  Effect.gen(function* () {
    const env = yield* SettingsConfig;
    const settings = {
      ...defaultOperatorSettingsPayload(),
      ...(env.decision1Questions === undefined
        ? {}
        : { decision1Questions: env.decision1Questions }),
    };
    return yield* memoryLiveOperatorSettings(settings);
  }),
);
