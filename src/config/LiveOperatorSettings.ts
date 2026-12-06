import { Context, Data, Effect, Layer, Ref, Semaphore } from "effect";
import { promptVersionId } from "../core/geminiPrompt.ts";
import {
  defaultOperatorSettingsPayload,
  type OperatorSettingsPayload,
  type OperatorSettingsVersion,
} from "../core/operatorSettings.ts";
import { SettingsConfig } from "./Config.ts";
import {
  OperatorSettingsStore,
  OperatorSettingsStoreError,
  OperatorSettingsStoreLive,
  type SaveVersionInput,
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

type Note = { readonly note?: string | undefined };

// The running process reads settings from `snapshot`. A save or rollback changes it at once.
// A failed write or reload keeps the previous snapshot.
// Saves and reloads run one at a time, so the snapshot stays on the live pointer.
export class LiveOperatorSettings extends Context.Service<
  LiveOperatorSettings,
  {
    readonly snapshot: () => Effect.Effect<OperatorSettingsView>;
    readonly listVersions: () => Effect.Effect<
      ReadonlyArray<OperatorSettingsVersion>,
      OperatorSettingsStoreError
    >;
    readonly applySave: (
      input: { readonly settings: OperatorSettingsPayload } & Note,
    ) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
    // Rollback writes a new version (kind "rollback") with a copy of the old settings.
    readonly applyRollback: (
      input: { readonly versionId: string } & Note,
    ) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
    readonly reloadFromStore: () => Effect.Effect<void, LiveOperatorSettingsReloadError>;
  }
>()("LiveOperatorSettings") {}

const toView = (version: OperatorSettingsVersion): OperatorSettingsView => ({
  ...version.settings,
  flashLitePromptVersionId: promptVersionId(version.settings.flashLitePrompt),
  liveVersionId: version.id,
});

const makeLiveOperatorSettings = (
  store: OperatorSettingsStore["Service"],
  initial: OperatorSettingsVersion,
) =>
  Effect.gen(function* () {
    const ref = yield* Ref.make(toView(initial));
    const lock = yield* Semaphore.make(1);

    const commit = (input: SaveVersionInput) =>
      lock.withPermits(1)(
        store.saveNewVersion(input).pipe(Effect.tap((version) => Ref.set(ref, toView(version)))),
      );

    return {
      snapshot: () => Ref.get(ref),
      listVersions: () => store.listVersions(),
      applySave: (input: { readonly settings: OperatorSettingsPayload } & Note) =>
        commit({ ...input, kind: "save" }),
      applyRollback: (input: { readonly versionId: string } & Note) =>
        store.listVersions().pipe(
          Effect.flatMap((versions) => {
            const target = versions.find((version) => version.id === input.versionId);
            return target === undefined
              ? Effect.fail(new OperatorSettingsStoreError({ reason: "version_not_found" }))
              : commit({
                  settings: target.settings,
                  kind: "rollback",
                  rollbackFrom: target.id,
                  note: input.note,
                });
          }),
        ),
      reloadFromStore: () =>
        lock.withPermits(1)(
          store.loadLive().pipe(
            Effect.flatMap((version) => Ref.set(ref, toView(version))),
            Effect.mapError(
              (error) => new LiveOperatorSettingsReloadError({ reason: error.reason }),
            ),
          ),
        ),
    };
  });

export const LiveOperatorSettingsLive = Layer.effect(
  LiveOperatorSettings,
  Effect.gen(function* () {
    const store = yield* OperatorSettingsStore;
    return yield* makeLiveOperatorSettings(store, yield* store.loadLive());
  }),
).pipe(Layer.provide(OperatorSettingsStoreLive));

// In-memory settings for unit tests that do not use the file store. Writes are not supported.
export const liveOperatorSettingsTest = (settings: OperatorSettingsPayload) => {
  const initial: OperatorSettingsVersion = {
    id: "test000000",
    createdAt: 0,
    kind: "save",
    settings,
  };
  return Layer.effect(
    LiveOperatorSettings,
    makeLiveOperatorSettings(
      {
        loadLive: () => Effect.succeed(initial),
        listVersions: () => Effect.succeed([initial]),
        saveNewVersion: () => Effect.die("not_implemented"),
      },
      initial,
    ),
  );
};

export const LiveOperatorSettingsTest = liveOperatorSettingsTest(defaultOperatorSettingsPayload());

// Uses `AI_RECEPTION_DECISION1_QUESTIONS_JSON` from the test settings layer when set.
export const LiveOperatorSettingsFromConfig = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* SettingsConfig;
    return liveOperatorSettingsTest({
      ...defaultOperatorSettingsPayload(),
      ...(env.decision1Questions === undefined
        ? {}
        : { decision1Questions: env.decision1Questions }),
    });
  }),
);
