import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Schema } from "effect";
import { SettingsConfig } from "./Config.ts";
import {
  defaultOperatorSettingsPayload,
  newOperatorSettingsVersionId,
  OperatorSettingsPayloadSchema,
  type OperatorSettingsPayload,
  type OperatorSettingsVersion,
  OperatorSettingsVersionSchema,
} from "../core/operatorSettings.ts";

const STORE_DIR = "operator-settings";
const VERSIONS_DIR = "versions";
const LIVE_FILE = "live.json";

export class OperatorSettingsStoreError extends Data.TaggedError("OperatorSettingsStoreError")<{
  readonly reason: string;
}> {}

const storeError = (reason: string) => new OperatorSettingsStoreError({ reason });

const decodeVersion = Schema.decodeUnknownEffect(OperatorSettingsVersionSchema);
const decodePayload = Schema.decodeUnknownEffect(OperatorSettingsPayloadSchema);
const decodeLive = Schema.decodeUnknownEffect(Schema.Struct({ versionId: Schema.String }));

const versionsDir = (dataDir: string) => join(dataDir, STORE_DIR, VERSIONS_DIR);
const livePath = (dataDir: string) => join(dataDir, STORE_DIR, LIVE_FILE);
const versionPath = (dataDir: string, id: string) => join(versionsDir(dataDir), `${id}.json`);

const readJson = (path: string) =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (error) => storeError(error instanceof Error ? error.message : "read_failed"),
  });

const writeJsonFile = (path: string, value: unknown) =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
    },
    catch: (error) => storeError(error instanceof Error ? error.message : "write_failed"),
  });

export type OperatorSettingsStoreService = {
  readonly loadLive: () => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
  readonly listVersions: () => Effect.Effect<
    ReadonlyArray<OperatorSettingsVersion>,
    OperatorSettingsStoreError
  >;
  readonly saveNewVersion: (input: {
    readonly settings: OperatorSettingsPayload;
    readonly note?: string;
    readonly kind: OperatorSettingsVersion["kind"];
    readonly rollbackFrom?: string;
  }) => Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>;
};

export class OperatorSettingsStore extends Context.Service<
  OperatorSettingsStore,
  OperatorSettingsStoreService
>()("OperatorSettingsStore") {}

const sortVersions = (versions: ReadonlyArray<OperatorSettingsVersion>) =>
  [...versions].sort((left, right) => right.createdAt - left.createdAt);

export const makeOperatorSettingsStore = (
  dataDir: string,
): Effect.Effect<OperatorSettingsStoreService> =>
  Effect.gen(function* () {
    const ensureInitial = Effect.gen(function* () {
      const exists = yield* readJson(livePath(dataDir)).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (exists) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      const id = newOperatorSettingsVersionId(now);
      const version: OperatorSettingsVersion = {
        id,
        createdAt: now,
        kind: "save",
        settings: defaultOperatorSettingsPayload(),
        note: "initial",
      };
      yield* Effect.tryPromise({
        try: () => mkdir(versionsDir(dataDir), { recursive: true }),
        catch: () => undefined,
      });
      yield* writeJsonFile(versionPath(dataDir, id), version);
      yield* writeJsonFile(livePath(dataDir), { versionId: id });
    });

    const loadVersion = (id: string) =>
      readJson(versionPath(dataDir, id)).pipe(
        Effect.flatMap((text) => decodeVersion(JSON.parse(text))),
        Effect.mapError(() => storeError("invalid_version")),
      );

    const loadLive = (): Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError> =>
      ensureInitial.pipe(
        Effect.flatMap(() => readJson(livePath(dataDir))),
        Effect.flatMap((text) =>
          Effect.try({
            try: () => JSON.parse(text) as unknown,
            catch: () => storeError("invalid_live_pointer"),
          }),
        ),
        Effect.flatMap((raw) =>
          decodeLive(raw).pipe(Effect.mapError(() => storeError("invalid_live_pointer"))),
        ),
        Effect.flatMap((pointer) => loadVersion(pointer.versionId)),
        Effect.mapError((error) =>
          error instanceof OperatorSettingsStoreError ? error : storeError("load_failed"),
        ),
      );

    const listVersions = () =>
      ensureInitial.pipe(
        Effect.flatMap(() =>
          Effect.tryPromise({
            try: () => readdir(versionsDir(dataDir)),
            catch: () => [] as string[],
          }),
        ),
        Effect.flatMap((names) =>
          Effect.forEach(
            names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)),
            (id) => loadVersion(id),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map(sortVersions),
        Effect.mapError(() => storeError("list_failed")),
      );

    const saveNewVersion = (input: {
      settings: OperatorSettingsPayload;
      note?: string;
      kind: OperatorSettingsVersion["kind"];
      rollbackFrom?: string;
    }) =>
      Effect.gen(function* () {
        const validated = yield* decodePayload(input.settings).pipe(
          Effect.mapError(() => storeError("invalid_payload")),
        );
        const now = yield* Clock.currentTimeMillis;
        const id = newOperatorSettingsVersionId(now);
        const version: OperatorSettingsVersion = {
          id,
          createdAt: now,
          kind: input.kind,
          settings: validated,
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.rollbackFrom === undefined ? {} : { rollbackFrom: input.rollbackFrom }),
        };
        yield* writeJsonFile(versionPath(dataDir, id), version);
        yield* writeJsonFile(livePath(dataDir), { versionId: id });
        return version;
      });

    return { loadLive, listVersions, saveNewVersion };
  });

export const OperatorSettingsStoreLive = Layer.effect(
  OperatorSettingsStore,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const dataDir = settings.dataDir ?? "./data";
    return yield* makeOperatorSettingsStore(dataDir);
  }),
);
