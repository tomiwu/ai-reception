import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Schema } from "effect";
import {
  defaultOperatorSettingsPayload,
  type OperatorSettingsPayload,
  type OperatorSettingsVersion,
  OperatorSettingsVersionIdSchema,
  OperatorSettingsVersionSchema,
} from "../core/operatorSettings.ts";
import { SettingsConfig } from "./Config.ts";

export class OperatorSettingsStoreError extends Data.TaggedError("OperatorSettingsStoreError")<{
  readonly reason: string;
}> {}

const storeError = (reason: string) => new OperatorSettingsStoreError({ reason });

const decodeVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OperatorSettingsVersionSchema),
);
const decodeLive = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ versionId: OperatorSettingsVersionIdSchema })),
);

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const readText = (path: string) =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (error) => storeError(isMissingFile(error) ? "not_found" : "read_failed"),
  });

// Write a temp file and rename it. A reader never sees a half-written file.
const writeJson = (path: string, value: unknown) =>
  Effect.tryPromise({
    try: async () => {
      const temp = `${path}.tmp`;
      await writeFile(temp, `${JSON.stringify(value)}\n`, "utf8");
      await rename(temp, path);
    },
    catch: () => storeError("write_failed"),
  });

export type SaveVersionInput = {
  readonly settings: OperatorSettingsPayload;
  readonly kind: OperatorSettingsVersion["kind"];
  readonly note?: string | undefined;
  readonly rollbackFrom?: string | undefined;
};

export type OperatorSettingsStoreService = {
  readonly loadLive: () => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
  readonly listVersions: () => Effect.Effect<
    ReadonlyArray<OperatorSettingsVersion>,
    OperatorSettingsStoreError
  >;
  readonly saveNewVersion: (
    input: SaveVersionInput,
  ) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
};

export class OperatorSettingsStore extends Context.Service<
  OperatorSettingsStore,
  OperatorSettingsStoreService
>()("OperatorSettingsStore") {}

// Files: <dataDir>/operator-settings/versions/<id>.json (immutable) and live.json (pointer).
// When live.json is missing, the first read writes `initial` as the first version.
// Any other read error leaves the pointer unchanged.
export const makeOperatorSettingsStore = (
  dataDir: string,
  initial: OperatorSettingsPayload = defaultOperatorSettingsPayload(),
): Effect.Effect<OperatorSettingsStoreService> =>
  Effect.sync(() => {
    const versionsDir = join(dataDir, "operator-settings", "versions");
    const livePath = join(dataDir, "operator-settings", "live.json");
    const versionPath = (id: string) => join(versionsDir, `${id}.json`);

    const saveNewVersion = (input: SaveVersionInput) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const version: OperatorSettingsVersion = {
          id: randomBytes(5).toString("hex"),
          createdAt: now,
          kind: input.kind,
          settings: input.settings,
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.rollbackFrom === undefined ? {} : { rollbackFrom: input.rollbackFrom }),
        };
        yield* Effect.tryPromise({
          try: () => mkdir(versionsDir, { recursive: true }),
          catch: () => storeError("write_failed"),
        });
        yield* writeJson(versionPath(version.id), version);
        // The live pointer moves only after the version file is on disk.
        yield* writeJson(livePath, { versionId: version.id });
        return version;
      });

    const ensureInitial = readText(livePath).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        error.reason === "not_found"
          ? saveNewVersion({ settings: initial, kind: "save", note: "initial" }).pipe(Effect.asVoid)
          : Effect.fail(error),
      ),
    );

    const loadVersion = (id: string) =>
      readText(versionPath(id)).pipe(
        Effect.flatMap(decodeVersion),
        Effect.mapError(() => storeError("invalid_version")),
      );

    const loadLive = () =>
      ensureInitial.pipe(
        Effect.flatMap(() => readText(livePath)),
        Effect.flatMap((text) =>
          decodeLive(text).pipe(Effect.mapError(() => storeError("invalid_live_pointer"))),
        ),
        Effect.flatMap((pointer) => loadVersion(pointer.versionId)),
      );

    const listVersions = () =>
      ensureInitial.pipe(
        Effect.flatMap(() =>
          Effect.tryPromise({
            try: () => readdir(versionsDir),
            catch: () => storeError("list_failed"),
          }),
        ),
        Effect.flatMap((names) =>
          Effect.forEach(
            names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)),
            loadVersion,
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((versions) => [...versions].sort((a, b) => b.createdAt - a.createdAt)),
      );

    return { loadLive, listVersions, saveNewVersion };
  });

export const OperatorSettingsStoreLive = Layer.effect(
  OperatorSettingsStore,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    // The env question list (`AI_RECEPTION_DECISION1_QUESTIONS_JSON`) seeds the first version.
    const initial = {
      ...defaultOperatorSettingsPayload(),
      ...(settings.decision1Questions === undefined
        ? {}
        : { decision1Questions: settings.decision1Questions }),
    };
    return yield* makeOperatorSettingsStore(settings.dataDir ?? "./data", initial);
  }),
);
