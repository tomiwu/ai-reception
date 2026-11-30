import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Ref, Schedule } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import type { GateDecisionReason } from "../core/motionGate.ts";
import {
  mergeZoneLabels,
  type HumanStoredLabel,
  type LlmStoredLabel,
  type MergedZoneLabel,
} from "../core/labelMerge.ts";
import { utcDayKey } from "../core/utcDay.ts";
import type { Frame } from "../frames/FrameSource.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import type { GatedZoneLabel } from "./GatedLabeler.ts";
import type { Zone, ZoneShape } from "../core/zones.ts";

const WRITE_WARN_MS = 60_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1_000;

export type LabelStoreMode = Settings["labelStore"];

export type LabelStoreZones = {
  readonly guest: ZoneShape;
  readonly staff?: ZoneShape;
};

export type LabelStoreSaveInput = {
  readonly frame: Frame;
  readonly crops: ReadonlyArray<ZoneCrop>;
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly gate: { readonly reason: GateDecisionReason };
  readonly zones: LabelStoreZones;
};

export type LabelStoreHumanInput = {
  readonly frameId: string;
  readonly zone: Zone;
  readonly verdict: "correct" | "wrong";
  readonly persons: number;
  readonly by: string;
  readonly source: HumanStoredLabel["source"];
  readonly channel: HumanStoredLabel["channel"];
  readonly at: number;
};

export type LabelStoreFrameRecord = {
  readonly frameId: string;
  readonly at: number;
  readonly frame: string;
  readonly crops: { readonly guest?: string; readonly staff?: string };
  readonly labels: ReadonlyArray<LlmStoredLabel>;
  readonly gate: { readonly reason: GateDecisionReason };
  readonly zones: LabelStoreZones;
};

export class LabelStoreWriteError extends Data.TaggedError("LabelStoreWriteError")<{
  readonly reason: string;
}> {}

export class LabelStore extends Context.Service<
  LabelStore,
  {
    readonly save: (input: LabelStoreSaveInput) => Effect.Effect<void>;
    readonly saveHuman: (input: LabelStoreHumanInput) => Effect.Effect<void>;
    readonly read: (frameId: string) => Effect.Effect<ReadonlyArray<MergedZoneLabel> | undefined>;
    readonly list: (
      day: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly frameId: string; readonly zones: ReadonlyArray<MergedZoneLabel> }>
    >;
    readonly runRetention: () => Effect.Effect<void>;
  }
>()("LabelStore") {}

const framePath = (dayDir: string, frameId: string) => join(dayDir, "frames", `${frameId}.jpg`);
const cropPath = (dayDir: string, frameId: string, zone: Zone) =>
  join(dayDir, "crops", `${frameId}-${zone}.jpg`);

const labelsPath = (dayDir: string) => join(dayDir, "labels.jsonl");
const humanPath = (dayDir: string) => join(dayDir, "human.jsonl");

const bytesFromGb = (gb: number) => Math.floor(gb * 1_024 * 1_024 * 1_024);

const parseJsonl = <T>(text: string): ReadonlyArray<T> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);

const readJsonl = (path: string): Effect.Effect<ReadonlyArray<unknown>, LabelStoreWriteError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const text = await readFile(path, "utf8");
        return parseJsonl(text);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return [];
        }
        throw error;
      }
    },
    catch: (error) =>
      new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) }),
  });

const writeBytes = (path: string, bytes: Uint8Array): Effect.Effect<void, LabelStoreWriteError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    },
    catch: (error) =>
      new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) }),
  });

const appendLine = (path: string, line: string): Effect.Effect<void, LabelStoreWriteError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, `${line}\n`, "utf8");
    },
    catch: (error) =>
      new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) }),
  });

const frameIdsWithHuman = (labels: ReadonlyArray<HumanStoredLabel>): Set<string> =>
  new Set(labels.map((label) => label.frameId));

const relative = (dayDir: string, abs: string) => abs.slice(dayDir.length + 1);

const shouldKeepFrame = (input: {
  readonly at: number;
  readonly frameId: string;
  readonly now: number;
  readonly frameStoreDays: number;
  readonly labelStoreDays: number;
  readonly humanIds: Set<string>;
}): boolean => {
  const ageMs = input.now - input.at;
  const frameMs = input.frameStoreDays * 86_400_000;
  const labelMs = input.labelStoreDays * 86_400_000;
  if (input.humanIds.has(input.frameId)) {
    return ageMs < labelMs;
  }
  return ageMs < frameMs;
};

const shouldKeepCrop = (input: {
  readonly at: number;
  readonly frameId: string;
  readonly now: number;
  readonly labelStoreDays: number;
  readonly humanIds: Set<string>;
}): boolean => {
  const ageMs = input.now - input.at;
  const labelMs = input.labelStoreDays * 86_400_000;
  if (input.humanIds.has(input.frameId)) {
    return ageMs < labelMs;
  }
  return ageMs < labelMs;
};

const dirSize = async (root: string): Promise<number> => {
  let total = 0;
  const walk = async (current: string) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        const info = await stat(path);
        total += info.size;
      }
    }
  };
  await walk(root);
  return total;
};

const dayFromName = (name: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name);
  if (match === null) {
    return undefined;
  }
  const [, year, month, day] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
};

export type LabelStoreFs = {
  readonly writeBytes: (
    path: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, LabelStoreWriteError>;
  readonly appendLine: (path: string, line: string) => Effect.Effect<void, LabelStoreWriteError>;
  readonly readJsonl: (path: string) => Effect.Effect<ReadonlyArray<unknown>, LabelStoreWriteError>;
};

const defaultFs: LabelStoreFs = { writeBytes, appendLine, readJsonl };

export const makeLabelStore = (fs: LabelStoreFs = defaultFs) =>
  Layer.effect(
    LabelStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const mode = settings.labelStore ?? "all";
      const labelStoreDays = settings.labelStoreDays ?? 30;
      const frameStoreDays = settings.frameStoreDays ?? 7;
      const dataMaxBytes = settings.dataMaxBytes ?? bytesFromGb(settings.dataMaxGb ?? 20);
      const lastWarn = yield* Ref.make<number | undefined>(undefined);

      const logWriteError = (error: LabelStoreWriteError) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = yield* Ref.get(lastWarn);
          if (last !== undefined && now - last < WRITE_WARN_MS) {
            return;
          }
          yield* Ref.set(lastWarn, now);
          yield* Effect.logWarning({ event: "label_store_write_failed", reason: error.reason });
        });

      const withWrite = <A>(effect: Effect.Effect<A, LabelStoreWriteError>) =>
        effect.pipe(
          Effect.catchTag("LabelStoreWriteError", (error) =>
            logWriteError(error).pipe(Effect.as(undefined as A)),
          ),
        );

      const dayDir = (at: number) => join(dataDir, utcDayKey(at));

      const save = (input: LabelStoreSaveInput) =>
        withWrite(
          Effect.gen(function* () {
            if (mode === "off") {
              return;
            }
            const hasFresh = input.labels.some((label) => !label.reused);
            if (mode === "labelled" && !hasFresh) {
              return;
            }
            const frameId = String(input.frame.at);
            const folder = dayDir(input.frame.at);
            const frameFile = framePath(folder, frameId);
            const cropPaths: { guest?: string; staff?: string } = {};
            yield* fs.writeBytes(frameFile, input.frame.jpeg);
            for (const crop of input.crops) {
              const path = cropPath(folder, frameId, crop.zone);
              cropPaths[crop.zone] = relative(folder, path);
              yield* fs.writeBytes(path, crop.jpeg);
            }
            const record: LabelStoreFrameRecord = {
              frameId,
              at: input.frame.at,
              frame: relative(folder, frameFile),
              crops: cropPaths,
              labels: input.labels.map((label) => ({
                zone: label.zone,
                persons: label.persons,
                confidence: label.confidence,
                model: label.model,
                reused: label.reused,
                at: label.at,
              })),
              gate: input.gate,
              zones: input.zones,
            };
            yield* fs.appendLine(labelsPath(folder), JSON.stringify(record));
          }),
        );

      const saveHuman = (input: LabelStoreHumanInput) =>
        withWrite(
          Effect.gen(function* () {
            const frameAt = Number(input.frameId);
            if (Number.isNaN(frameAt)) {
              yield* Effect.logWarning({
                event: "label_store_bad_frame_id",
                frameId: input.frameId,
              });
              return;
            }
            const folder = dayDir(frameAt);
            const line: HumanStoredLabel = { ...input, frameId: input.frameId };
            yield* fs.appendLine(humanPath(folder), JSON.stringify(line));
          }),
        );

      const readFrameRecord = (
        frameId: string,
      ): Effect.Effect<LabelStoreFrameRecord | undefined, LabelStoreWriteError> =>
        Effect.gen(function* () {
          const at = Number(frameId);
          if (Number.isNaN(at)) {
            return undefined;
          }
          const folder = dayDir(at);
          const rows = (yield* fs.readJsonl(
            labelsPath(folder),
          )) as ReadonlyArray<LabelStoreFrameRecord>;
          return rows.find((row) => row.frameId === frameId);
        });

      const humanForFrame = (
        frameId: string,
      ): Effect.Effect<ReadonlyArray<HumanStoredLabel>, LabelStoreWriteError> =>
        Effect.gen(function* () {
          const at = Number(frameId);
          if (Number.isNaN(at)) {
            return [];
          }
          const folder = dayDir(at);
          return (yield* fs.readJsonl(humanPath(folder))) as ReadonlyArray<HumanStoredLabel>;
        });

      const read = (frameId: string): Effect.Effect<ReadonlyArray<MergedZoneLabel> | undefined> =>
        Effect.gen(function* () {
          const record = yield* readFrameRecord(frameId);
          if (record === undefined) {
            return undefined;
          }
          const human = yield* humanForFrame(frameId);
          return mergeZoneLabels(
            record.labels,
            human.filter((label) => label.frameId === frameId),
          );
        }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(undefined)));

      const list = (day: string) =>
        Effect.gen(function* () {
          const folder = join(dataDir, day);
          const rows = (yield* fs.readJsonl(
            labelsPath(folder),
          )) as ReadonlyArray<LabelStoreFrameRecord>;
          const human = (yield* fs.readJsonl(humanPath(folder))) as ReadonlyArray<HumanStoredLabel>;
          return rows.map((row) => ({
            frameId: row.frameId,
            zones: mergeZoneLabels(
              row.labels,
              human.filter((label) => label.frameId === row.frameId),
            ),
          }));
        }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed([])));

      const runRetention = () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          let deletedFrames = 0;
          let deletedCrops = 0;
          let deletedBytes = 0;

          const entries = yield* Effect.tryPromise({
            try: () => readdir(dataDir, { withFileTypes: true }),
            catch: (error) =>
              new LabelStoreWriteError({
                reason: error instanceof Error ? error.message : String(error),
              }),
          }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed([])));

          for (const entry of entries) {
            if (!entry.isDirectory()) {
              continue;
            }
            const folder = join(dataDir, entry.name);
            const human = (yield* fs.readJsonl(
              humanPath(folder),
            )) as ReadonlyArray<HumanStoredLabel>;
            const humanIds = frameIdsWithHuman(human);
            const rows = (yield* fs.readJsonl(
              labelsPath(folder),
            )) as ReadonlyArray<LabelStoreFrameRecord>;

            const keptRows: Array<LabelStoreFrameRecord> = [];

            for (const row of rows) {
              let frameKeep = shouldKeepFrame({
                at: row.at,
                frameId: row.frameId,
                now,
                frameStoreDays,
                labelStoreDays,
                humanIds,
              });
              const nextCrops: { guest?: string; staff?: string } = { ...(row.crops ?? {}) };

              if (!frameKeep) {
                const frameFile = join(folder, row.frame);
                const removed = yield* Effect.tryPromise({
                  try: async () => {
                    const info = await stat(frameFile);
                    await rm(frameFile, { force: true });
                    return info.size;
                  },
                  catch: () => new LabelStoreWriteError({ reason: "delete frame" }),
                }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(0)));
                deletedFrames += 1;
                deletedBytes += removed;
                frameKeep = false;
              }

              for (const zone of ["guest", "staff"] as const) {
                const rel = row.crops?.[zone];
                if (rel === undefined) {
                  continue;
                }
                const cropFile = join(folder, rel);
                if (
                  !shouldKeepCrop({
                    at: row.at,
                    frameId: row.frameId,
                    now,
                    labelStoreDays,
                    humanIds,
                  })
                ) {
                  const removed = yield* Effect.tryPromise({
                    try: async () => {
                      const info = await stat(cropFile);
                      await rm(cropFile, { force: true });
                      return info.size;
                    },
                    catch: () => new LabelStoreWriteError({ reason: "delete crop" }),
                  }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(0)));
                  deletedCrops += 1;
                  deletedBytes += removed;
                  delete nextCrops[zone];
                }
              }

              const labelAgeOk = row.at + labelStoreDays * 86_400_000 >= now;
              const cropLeft = Object.values(nextCrops).some((value) => value !== undefined);
              if (labelAgeOk || cropLeft || frameKeep) {
                keptRows.push({ ...row, crops: nextCrops });
              }
            }

            if (keptRows.length !== rows.length) {
              const body =
                keptRows.length === 0
                  ? ""
                  : `${keptRows.map((row) => JSON.stringify(row)).join("\n")}\n`;
              yield* Effect.tryPromise({
                try: () => writeFile(labelsPath(folder), body, "utf8"),
                catch: (error) =>
                  new LabelStoreWriteError({
                    reason: error instanceof Error ? error.message : String(error),
                  }),
              }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.void));
            }
          }

          let total = yield* Effect.tryPromise({
            try: () => dirSize(dataDir),
            catch: (error) =>
              new LabelStoreWriteError({
                reason: error instanceof Error ? error.message : String(error),
              }),
          }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(0)));

          if (total > dataMaxBytes) {
            const dayFolders = entries
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name)
              .map((name) => ({ name, at: dayFromName(name) }))
              .filter((item): item is { name: string; at: number } => item.at !== undefined)
              .sort((left, right) => left.at - right.at);

            for (const folder of dayFolders) {
              if (total <= dataMaxBytes) {
                break;
              }
              const path = join(dataDir, folder.name);
              const human = (yield* fs.readJsonl(
                humanPath(path),
              )) as ReadonlyArray<HumanStoredLabel>;
              if (human.length > 0) {
                continue;
              }
              const size = yield* Effect.tryPromise({
                try: () => dirSize(path),
                catch: () => new LabelStoreWriteError({ reason: "size" }),
              }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(0)));
              yield* Effect.tryPromise({
                try: () => rm(path, { recursive: true, force: true }),
                catch: () => new LabelStoreWriteError({ reason: "rm day" }),
              }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.void));
              total -= size;
              deletedBytes += size;
            }
          }

          yield* Effect.logInfo({
            event: "label_store_retention",
            deletedFrames,
            deletedCrops,
            deletedBytes,
          });
        }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.void));

      return { save, saveHuman, read, list, runRetention };
    }),
  );

export const LabelStoreLive = makeLabelStore();

export const labelStoreRetention = Effect.gen(function* () {
  const store = yield* LabelStore;
  yield* store.runRetention();
}).pipe(Effect.repeat(Schedule.spaced(RETENTION_INTERVAL_MS)));
