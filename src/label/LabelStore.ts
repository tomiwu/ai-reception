import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import {
  Clock,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import {
  type HumanStoredLabel,
  HumanStoredLabelSchema,
  LlmStoredLabelSchema,
  type MergedZoneLabel,
  mergeZoneLabels,
} from "../core/labelMerge.ts";
import type { GateDecisionReason } from "../core/motionGate.ts";
import type { PersonFilterResult } from "../core/personFilter.ts";
import { alertStartFromId, type StoredFeedback, StoredFeedbackSchema } from "../core/feedback.ts";
import { utcDayKey } from "../core/utcDay.ts";
import type { Zone, ZoneShape } from "../core/zones.ts";
import type { Frame } from "../frames/FrameSource.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import type { GatedZoneLabel } from "./GatedLabeler.ts";

const WRITE_WARN_MS = 60_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const DAY_MS = 86_400_000;
const DAY_NAME = /^(\d{4})-(\d{2})-(\d{2})$/;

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
  readonly filter?: PersonFilterResult | undefined;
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

const ZoneShapeSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Rect"),
    x: Schema.Finite,
    y: Schema.Finite,
    w: Schema.Finite,
    h: Schema.Finite,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Polygon"),
    points: Schema.Array(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })),
  }),
]);

const FrameRecordSchema = Schema.Struct({
  frameId: Schema.String,
  at: Schema.Finite,
  frame: Schema.String,
  crops: Schema.Struct({
    guest: Schema.optionalKey(Schema.String),
    staff: Schema.optionalKey(Schema.String),
  }),
  labels: Schema.Array(LlmStoredLabelSchema),
  gate: Schema.Struct({
    reason: Schema.Literals(["first", "changed", "too_old", "unchanged"] as const),
  }),
  filter: Schema.optional(
    Schema.Struct({
      decision: Schema.Literals(["call_llm", "reuse", "skip_empty"] as const),
      periodicSample: Schema.Boolean,
    }),
  ),
  zones: Schema.Struct({
    guest: ZoneShapeSchema,
    staff: Schema.optionalKey(ZoneShapeSchema),
  }),
});

export type LabelStoreFrameRecord = Schema.Schema.Type<typeof FrameRecordSchema>;

export class LabelStoreWriteError extends Data.TaggedError("LabelStoreWriteError")<{
  readonly reason: string;
}> {}

export class LabelStore extends Context.Service<
  LabelStore,
  {
    readonly save: (input: LabelStoreSaveInput) => Effect.Effect<void>;
    readonly saveHuman: (input: LabelStoreHumanInput) => Effect.Effect<void>;
    readonly saveFeedback: (input: StoredFeedback) => Effect.Effect<void>;
    readonly read: (frameId: string) => Effect.Effect<ReadonlyArray<MergedZoneLabel> | undefined>;
    readonly readFrameJpeg: (frameId: string) => Effect.Effect<Uint8Array | undefined>;
    readonly list: (
      day: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly frameId: string; readonly zones: ReadonlyArray<MergedZoneLabel> }>
    >;
    readonly runRetention: () => Effect.Effect<void>;
  }
>()("LabelStore") {}

type RemovedFile = { readonly deleted: boolean; readonly bytes: number };

type Rows<A> = { readonly _tag: "Ok"; readonly rows: ReadonlyArray<A> } | { readonly _tag: "Bad" };

export type LabelStoreFs = {
  readonly writeBytes: (
    path: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, LabelStoreWriteError>;
  readonly appendLine: (path: string, line: string) => Effect.Effect<void, LabelStoreWriteError>;
  readonly readText: (path: string) => Effect.Effect<string | undefined, LabelStoreWriteError>;
  readonly writeText: (path: string, text: string) => Effect.Effect<void, LabelStoreWriteError>;
  readonly removeFile: (path: string) => Effect.Effect<RemovedFile, LabelStoreWriteError>;
  readonly listDayDirs: (dir: string) => Effect.Effect<ReadonlyArray<string>, LabelStoreWriteError>;
  readonly dirSize: (dir: string) => Effect.Effect<number, LabelStoreWriteError>;
  readonly removeDir: (dir: string) => Effect.Effect<void, LabelStoreWriteError>;
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errnoCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === "string" ? code : undefined;
};

const writeError = (error: unknown) => new LabelStoreWriteError({ reason: errorText(error) });

const isDayName = (name: string): boolean => DAY_NAME.test(name);

const dayStart = (name: string): number | undefined => {
  const match = DAY_NAME.exec(name);
  const year = match?.[1];
  const month = match?.[2];
  const day = match?.[3];
  if (year === undefined || month === undefined || day === undefined) {
    return undefined;
  }
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
};

const framePath = (dayDir: string, frameId: string) => join(dayDir, "frames", `${frameId}.jpg`);
const cropPath = (dayDir: string, frameId: string, zone: Zone) =>
  join(dayDir, "crops", `${frameId}-${zone}.jpg`);
const labelsPath = (dayDir: string) => join(dayDir, "labels.jsonl");
const humanPath = (dayDir: string) => join(dayDir, "human.jsonl");
const feedbackPath = (dayDir: string) => join(dayDir, "feedback.jsonl");

const bytesFromGb = (gb: number) => Math.floor(gb * 1_024 * 1_024 * 1_024);

const withinDays = (at: number, now: number, days: number) => now - at < days * DAY_MS;

const frameAtOf = (label: HumanStoredLabel): number => {
  const parsed = Number(label.frameId);
  return Number.isFinite(parsed) ? parsed : label.at;
};

const safeChild = (dayDir: string, relPath: string): string | undefined => {
  if (relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\")) {
    return undefined;
  }
  const parts = relPath.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    return undefined;
  }
  return join(dayDir, relPath);
};

const noDays: ReadonlyArray<string> = [];

const sameRows = (left: ReadonlyArray<unknown>, right: ReadonlyArray<unknown>): boolean =>
  left.length === right.length &&
  left.every((row, index) => JSON.stringify(row) === JSON.stringify(right[index]));

const decodeFrameLine = Schema.decodeUnknownOption(Schema.fromJsonString(FrameRecordSchema));
const decodeHumanLine = Schema.decodeUnknownOption(Schema.fromJsonString(HumanStoredLabelSchema));
const decodeFeedbackLine = Schema.decodeUnknownOption(Schema.fromJsonString(StoredFeedbackSchema));

export const labelStoreFs: LabelStoreFs = {
  writeBytes: (path, bytes) =>
    Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes);
      },
      catch: writeError,
    }),
  appendLine: (path, line) =>
    Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, `${line}\n`, "utf8");
      },
      catch: writeError,
    }),
  readText: (path) =>
    Effect.tryPromise({
      try: async () => {
        try {
          return await readFile(path, "utf8");
        } catch (error) {
          if (errnoCode(error) === "ENOENT") {
            return undefined;
          }
          throw error;
        }
      },
      catch: writeError,
    }),
  writeText: (path, text) =>
    Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text, "utf8");
      },
      catch: writeError,
    }),
  removeFile: (path) =>
    Effect.tryPromise({
      try: async () => {
        try {
          const info = await stat(path);
          await rm(path, { force: true });
          return { deleted: true, bytes: info.size };
        } catch (error) {
          if (errnoCode(error) === "ENOENT") {
            return { deleted: false, bytes: 0 };
          }
          throw error;
        }
      },
      catch: writeError,
    }),
  listDayDirs: (dir) =>
    Effect.tryPromise({
      try: async () => {
        try {
          const entries = await readdir(dir, { withFileTypes: true });
          return entries
            .filter((entry) => entry.isDirectory() && isDayName(entry.name))
            .map((entry) => entry.name)
            .sort();
        } catch (error) {
          if (errnoCode(error) === "ENOENT") {
            return [];
          }
          throw error;
        }
      },
      catch: writeError,
    }),
  dirSize: (dir) =>
    Effect.tryPromise({
      try: async () => {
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
        try {
          await walk(dir);
        } catch (error) {
          if (errnoCode(error) === "ENOENT") {
            return 0;
          }
          throw error;
        }
        return total;
      },
      catch: writeError,
    }),
  removeDir: (dir) =>
    Effect.tryPromise({
      try: () => rm(dir, { recursive: true, force: true }),
      catch: writeError,
    }),
};

const readRows = <A>(
  fileSystem: LabelStoreFs,
  path: string,
  decode: (line: string) => Option.Option<A>,
): Effect.Effect<Rows<A>, LabelStoreWriteError> =>
  Effect.gen(function* () {
    const text = yield* fileSystem.readText(path);
    if (text === undefined) {
      return { _tag: "Ok", rows: [] };
    }
    const rows: Array<A> = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const decoded = decode(trimmed);
      if (Option.isNone(decoded)) {
        return { _tag: "Bad" };
      }
      rows.push(decoded.value);
    }
    return { _tag: "Ok", rows };
  });

const orBad = <A>(effect: Effect.Effect<Rows<A>, LabelStoreWriteError>) =>
  effect.pipe(
    Effect.catchTag("LabelStoreWriteError", () => Effect.succeed({ _tag: "Bad" as const })),
  );

export type StoredDay = {
  readonly day: string;
  readonly frames: ReadonlyArray<LabelStoreFrameRecord> | undefined;
  readonly human: ReadonlyArray<HumanStoredLabel> | undefined;
  readonly feedback: ReadonlyArray<StoredFeedback> | undefined;
  readonly bytes: number;
};

export const readLabelDirectory = (
  dataDir: string,
): Effect.Effect<ReadonlyArray<StoredDay>, LabelStoreWriteError> =>
  Effect.gen(function* () {
    const names = yield* labelStoreFs.listDayDirs(dataDir);
    const days: Array<StoredDay> = [];
    for (const day of names) {
      const folder = join(dataDir, day);
      const frames = yield* orBad(readRows(labelStoreFs, labelsPath(folder), decodeFrameLine));
      const human = yield* orBad(readRows(labelStoreFs, humanPath(folder), decodeHumanLine));
      const feedback = yield* orBad(
        readRows(labelStoreFs, feedbackPath(folder), decodeFeedbackLine),
      );
      const bytes = yield* labelStoreFs.dirSize(folder);
      days.push({
        day,
        frames: frames._tag === "Ok" ? frames.rows : undefined,
        human: human._tag === "Ok" ? human.rows : undefined,
        feedback: feedback._tag === "Ok" ? feedback.rows : undefined,
        bytes,
      });
    }
    return days;
  });

const zonesOf = (zones: LabelStoreZones): LabelStoreFrameRecord["zones"] =>
  zones.staff === undefined ? { guest: zones.guest } : { guest: zones.guest, staff: zones.staff };

export const makeLabelStore = (fs: LabelStoreFs = labelStoreFs) =>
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
      // Retention rewrites a day file. A save must not append during that rewrite.
      const lock = yield* Semaphore.make(1);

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

      const withWrite = (effect: Effect.Effect<void, LabelStoreWriteError>) =>
        effect.pipe(Effect.catchTag("LabelStoreWriteError", (error) => logWriteError(error)));

      const dayDir = (at: number) => join(dataDir, utcDayKey(at));

      const writeFrame = (input: LabelStoreSaveInput) =>
        Effect.gen(function* () {
          const frameId = String(input.frame.at);
          const folder = dayDir(input.frame.at);
          const frameFile = framePath(folder, frameId);
          const crops: { guest?: string; staff?: string } = {};
          yield* fs.writeBytes(frameFile, input.frame.jpeg);
          for (const crop of input.crops) {
            const path = cropPath(folder, frameId, crop.zone);
            crops[crop.zone] = relative(folder, path);
            yield* fs.writeBytes(path, crop.jpeg);
          }
          const record: LabelStoreFrameRecord = {
            frameId,
            at: input.frame.at,
            frame: relative(folder, frameFile),
            crops,
            labels: input.labels.map((label) => ({
              zone: label.zone,
              persons: label.persons,
              confidence: label.confidence,
              model: label.model,
              reused: label.reused,
              at: label.at,
              ...(label.source === undefined ? {} : { source: label.source }),
              ...(label.promptVersion === undefined ? {} : { promptVersion: label.promptVersion }),
            })),
            gate: input.gate,
            zones: zonesOf(input.zones),
            ...(input.filter === undefined ? {} : { filter: input.filter }),
          };
          yield* fs.appendLine(labelsPath(folder), JSON.stringify(record));
        });

      const save = (input: LabelStoreSaveInput) => {
        if (mode === "off") {
          return Effect.void;
        }
        if (mode === "labelled" && input.labels.every((label) => label.reused)) {
          return Effect.void;
        }
        return withWrite(lock.withPermit(writeFrame(input)));
      };

      const saveHuman = (input: LabelStoreHumanInput) => {
        const frameAt = Number(input.frameId);
        if (!Number.isFinite(frameAt)) {
          return Effect.logWarning({ event: "label_store_bad_frame_id", frameId: input.frameId });
        }
        const line: HumanStoredLabel = { ...input, frameId: input.frameId };
        return withWrite(
          lock.withPermit(fs.appendLine(humanPath(dayDir(frameAt)), JSON.stringify(line))),
        );
      };

      const saveFeedback = (input: StoredFeedback) => {
        const alertStart = alertStartFromId(input.alertId) ?? input.at;
        return withWrite(
          lock.withPermit(fs.appendLine(feedbackPath(dayDir(alertStart)), JSON.stringify(input))),
        );
      };

      const mergedFrom = (
        folder: string,
        frameId: string,
        labels: LabelStoreFrameRecord["labels"],
      ) =>
        Effect.gen(function* () {
          const human = yield* orBad(readRows(fs, humanPath(folder), decodeHumanLine));
          if (human._tag === "Bad") {
            return undefined;
          }
          return mergeZoneLabels(
            labels,
            human.rows.filter((label) => label.frameId === frameId),
          );
        });

      const read = (frameId: string) => {
        const at = Number(frameId);
        if (!Number.isFinite(at)) {
          return Effect.succeed(undefined);
        }
        return lock.withPermit(
          Effect.gen(function* () {
            const folder = dayDir(at);
            const frames = yield* orBad(readRows(fs, labelsPath(folder), decodeFrameLine));
            if (frames._tag === "Bad") {
              return undefined;
            }
            const record = frames.rows.find((row) => row.frameId === frameId);
            if (record === undefined) {
              return undefined;
            }
            return yield* mergedFrom(folder, frameId, record.labels);
          }),
        );
      };

      const readFrameJpeg = (frameId: string) => {
        const at = Number(frameId);
        if (!Number.isFinite(at)) {
          return Effect.succeed(undefined);
        }
        return lock.withPermit(
          Effect.gen(function* () {
            const folder = dayDir(at);
            const frames = yield* orBad(readRows(fs, labelsPath(folder), decodeFrameLine));
            if (frames._tag === "Bad") {
              return undefined;
            }
            const record = frames.rows.find((row) => row.frameId === frameId);
            if (record === undefined) {
              return undefined;
            }
            const path = safeChild(folder, record.frame);
            if (path === undefined) {
              return undefined;
            }
            return yield* Effect.tryPromise({
              try: async () => new Uint8Array(await readFile(path)),
              catch: writeError,
            }).pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(undefined)));
          }),
        );
      };

      const list = (day: string) => {
        if (!isDayName(day)) {
          return Effect.succeed([]);
        }
        return lock.withPermit(
          Effect.gen(function* () {
            const folder = join(dataDir, day);
            const frames = yield* orBad(readRows(fs, labelsPath(folder), decodeFrameLine));
            if (frames._tag === "Bad") {
              return [];
            }
            const human = yield* orBad(readRows(fs, humanPath(folder), decodeHumanLine));
            if (human._tag === "Bad") {
              return [];
            }
            return frames.rows.map((row) => ({
              frameId: row.frameId,
              zones: mergeZoneLabels(
                row.labels,
                human.rows.filter((label) => label.frameId === row.frameId),
              ),
            }));
          }),
        );
      };

      const removeQuiet = (path: string) =>
        fs
          .removeFile(path)
          .pipe(
            Effect.catchTag("LabelStoreWriteError", () =>
              Effect.succeed({ deleted: false, bytes: 0 }),
            ),
          );

      const replaceJsonl = (
        path: string,
        before: ReadonlyArray<unknown>,
        after: ReadonlyArray<unknown>,
      ) =>
        Effect.gen(function* () {
          if (sameRows(before, after)) {
            return;
          }
          if (after.length === 0) {
            yield* removeQuiet(path);
            return;
          }
          yield* fs
            .writeText(path, `${after.map((row) => JSON.stringify(row)).join("\n")}\n`)
            .pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.void));
        });

      const pruneDay = (folder: string, now: number) =>
        Effect.gen(function* () {
          let deletedFrames = 0;
          let deletedCrops = 0;
          let deletedBytes = 0;
          const frames = yield* orBad(readRows(fs, labelsPath(folder), decodeFrameLine));
          const human = yield* orBad(readRows(fs, humanPath(folder), decodeHumanLine));
          const feedback = yield* orBad(readRows(fs, feedbackPath(folder), decodeFeedbackLine));
          if (frames._tag === "Bad" || human._tag === "Bad" || feedback._tag === "Bad") {
            yield* Effect.logWarning({ event: "label_store_day_unreadable", day: folder });
            return { deletedFrames, deletedCrops, deletedBytes };
          }
          const humanIds = new Set(human.rows.map((label) => label.frameId));
          const feedbackIds = new Set(feedback.rows.flatMap((row) => row.frameIds));
          const kept: Array<LabelStoreFrameRecord> = [];
          for (const row of frames.rows) {
            const keepLabel = withinDays(row.at, now, labelStoreDays);
            const keepFrame = withinDays(
              row.at,
              now,
              humanIds.has(row.frameId) || feedbackIds.has(row.frameId)
                ? labelStoreDays
                : frameStoreDays,
            );
            if (!keepFrame) {
              const frameFile = safeChild(folder, row.frame);
              if (frameFile !== undefined) {
                const removed = yield* removeQuiet(frameFile);
                if (removed.deleted) {
                  deletedFrames += 1;
                  deletedBytes += removed.bytes;
                }
              }
            }
            const crops: { guest?: string; staff?: string } = {};
            for (const zone of ["guest", "staff"] as const) {
              const rel = row.crops[zone];
              if (rel === undefined) {
                continue;
              }
              if (!keepLabel) {
                const cropFile = safeChild(folder, rel);
                if (cropFile !== undefined) {
                  const removed = yield* removeQuiet(cropFile);
                  if (removed.deleted) {
                    deletedCrops += 1;
                    deletedBytes += removed.bytes;
                  }
                }
                continue;
              }
              crops[zone] = rel;
            }
            if (keepLabel || keepFrame || crops.guest !== undefined || crops.staff !== undefined) {
              kept.push({ ...row, crops });
            }
          }
          yield* replaceJsonl(labelsPath(folder), frames.rows, kept);
          const keptHuman = human.rows.filter((label) =>
            withinDays(frameAtOf(label), now, labelStoreDays),
          );
          yield* replaceJsonl(humanPath(folder), human.rows, keptHuman);
          const keptFeedback = feedback.rows.filter((row) =>
            withinDays(alertStartFromId(row.alertId) ?? row.at, now, labelStoreDays),
          );
          yield* replaceJsonl(feedbackPath(folder), feedback.rows, keptFeedback);
          return { deletedFrames, deletedCrops, deletedBytes };
        });

      const retain = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        let deletedFrames = 0;
        let deletedCrops = 0;
        let deletedBytes = 0;
        const days = yield* fs
          .listDayDirs(dataDir)
          .pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(noDays)));

        for (const day of days) {
          const counts = yield* pruneDay(join(dataDir, day), now);
          deletedFrames += counts.deletedFrames;
          deletedCrops += counts.deletedCrops;
          deletedBytes += counts.deletedBytes;
        }

        const total = yield* fs
          .dirSize(dataDir)
          .pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(undefined)));
        if (total !== undefined && total > dataMaxBytes) {
          let left = total;
          const ordered = days
            .flatMap((name) => {
              const at = dayStart(name);
              return at === undefined ? [] : [{ name, at }];
            })
            .sort((leftDay, rightDay) => leftDay.at - rightDay.at);
          for (const folder of ordered) {
            if (left <= dataMaxBytes) {
              break;
            }
            const path = join(dataDir, folder.name);
            const human = yield* orBad(readRows(fs, humanPath(path), decodeHumanLine));
            if (human._tag === "Bad" || human.rows.length > 0) {
              continue;
            }
            const size = yield* fs
              .dirSize(path)
              .pipe(Effect.catchTag("LabelStoreWriteError", () => Effect.succeed(0)));
            const removed = yield* fs.removeDir(path).pipe(
              Effect.match({
                onFailure: () => false,
                onSuccess: () => true,
              }),
            );
            if (removed) {
              left -= size;
              deletedBytes += size;
            }
          }
        }

        yield* Effect.logInfo({
          event: "label_store_retention",
          deletedFrames,
          deletedCrops,
          deletedBytes,
        });
      });

      const runRetention = () => lock.withPermit(retain);

      return { save, saveHuman, saveFeedback, read, readFrameJpeg, list, runRetention };
    }),
  );

export const LabelStoreLive = makeLabelStore();

export const labelStoreRetention = Effect.gen(function* () {
  const store = yield* LabelStore;
  yield* store.runRetention();
}).pipe(Effect.repeat(Schedule.spaced(RETENTION_INTERVAL_MS)));
