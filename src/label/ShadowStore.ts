import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Option, Ref, Schema } from "effect";
import { SettingsConfig, usesLocalShadow } from "../config/Config.ts";
import { type HumanStoredLabel, HumanStoredLabelSchema } from "../core/labelMerge.ts";
import type { PersonFilterResult } from "../core/personFilter.ts";
import type { ReceptionState } from "../core/receptionState.ts";
import {
  labelOf,
  ShadowRecordSchema,
  type ShadowRecordView,
  type ShadowZoneSnapshot,
  zonesAgree,
} from "../core/shadowRecord.ts";
import { utcDayKey } from "../core/utcDay.ts";
import type { GatedZoneLabel, LocalLabelChosen } from "./GatedLabeler.ts";
import type { ZoneLabel } from "./Labeler.ts";
import { labelStoreFs } from "./LabelStore.ts";

const WRITE_WARN_MS = 60_000;

export class ShadowStoreWriteError extends Data.TaggedError("ShadowStoreWriteError")<{
  readonly reason: string;
}> {}

export type ShadowSaveInput = {
  readonly frameId: string;
  readonly at: number;
  readonly receptionState: ReceptionState;
  readonly llm: ReadonlyArray<GatedZoneLabel>;
  readonly local: ReadonlyArray<ZoneLabel> | undefined;
  readonly filter: PersonFilterResult | undefined;
  readonly chosen?: LocalLabelChosen;
};

export class ShadowStore extends Context.Service<
  ShadowStore,
  {
    readonly save: (input: ShadowSaveInput) => Effect.Effect<void>;
  }
>()("ShadowStore") {}

const shadowPath = (dataDir: string, at: number) => join(dataDir, utcDayKey(at), "shadow.jsonl");

const decodeShadowLine = Schema.decodeUnknownOption(Schema.fromJsonString(ShadowRecordSchema));
const decodeHumanLine = Schema.decodeUnknownOption(Schema.fromJsonString(HumanStoredLabelSchema));

const linesOf = <A>(text: string, decode: (line: string) => Option.Option<A>): Array<A> => {
  const rows: Array<A> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const decoded = decode(trimmed);
    if (Option.isSome(decoded)) {
      rows.push(decoded.value);
    }
  }
  return rows;
};

const readText = (path: string) =>
  labelStoreFs
    .readText(path)
    .pipe(Effect.mapError((error) => new ShadowStoreWriteError({ reason: error.reason })));

const humanByFrame = (rows: ReadonlyArray<HumanStoredLabel>) => {
  const map = new Map<string, Array<HumanStoredLabel>>();
  for (const row of rows) {
    const found = map.get(row.frameId);
    if (found === undefined) {
      map.set(row.frameId, [row]);
    } else {
      found.push(row);
    }
  }
  return map;
};

export const readShadowRecords = (
  dataDir: string,
  fromDay?: string,
  toDay?: string,
): Effect.Effect<ReadonlyArray<ShadowRecordView>, ShadowStoreWriteError> =>
  Effect.gen(function* () {
    const names = yield* labelStoreFs
      .listDayDirs(dataDir)
      .pipe(Effect.mapError((error) => new ShadowStoreWriteError({ reason: error.reason })));
    const inRange = names.filter((day) => {
      if (fromDay !== undefined && day < fromDay) {
        return false;
      }
      if (toDay !== undefined && day > toDay) {
        return false;
      }
      return true;
    });
    const rows: Array<ShadowRecordView> = [];
    for (const day of inRange) {
      const folder = join(dataDir, day);
      const text = yield* readText(join(folder, "shadow.jsonl"));
      if (text === undefined) {
        continue;
      }
      const humanText = yield* readText(join(folder, "human.jsonl"));
      const humans =
        humanText === undefined ? undefined : humanByFrame(linesOf(humanText, decodeHumanLine));
      for (const record of linesOf(text, decodeShadowLine)) {
        const human = humans?.get(record.frameId);
        rows.push(human === undefined ? record : { ...record, human });
      }
    }
    return rows;
  });

const zoneSnapshot = (
  label: GatedZoneLabel | ZoneLabel,
  reused: boolean | undefined,
): ShadowZoneSnapshot => ({
  zone: label.zone,
  persons: label.persons,
  confidence: label.confidence,
  model: label.model,
  ...(reused === undefined ? {} : { reused }),
});

const agreeFlag = (
  llm: ReadonlyArray<ShadowZoneSnapshot>,
  local: ReadonlyArray<ShadowZoneSnapshot> | undefined,
  zone: "guest" | "staff",
): boolean | undefined => {
  const llmLabel = labelOf(llm, zone);
  if (llmLabel === undefined) {
    return zone === "guest" ? false : undefined;
  }
  return zonesAgree(llmLabel, local === undefined ? undefined : labelOf(local, zone));
};

const toShadow = (input: ShadowSaveInput): ShadowRecordView => {
  const llm = input.llm.map((label) => zoneSnapshot(label, label.reused));
  const local = input.local?.map((label) => zoneSnapshot(label, undefined));
  const staff = agreeFlag(llm, local, "staff");
  return {
    frameId: input.frameId,
    at: input.at,
    receptionState: input.receptionState,
    llm,
    ...(local === undefined ? {} : { local }),
    agree: {
      guest: agreeFlag(llm, local, "guest") === true,
      ...(staff === undefined ? {} : { staff }),
    },
    periodicSample: input.filter?.periodicSample ?? false,
    personFilterSkip: input.filter?.decision === "skip_empty",
    ...(input.chosen === undefined ? {} : { chosen: input.chosen }),
  };
};

export const makeShadowStore = () =>
  Layer.effect(
    ShadowStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const lastWarn = yield* Ref.make<number | undefined>(undefined);

      const logWriteError = (error: ShadowStoreWriteError) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = yield* Ref.get(lastWarn);
          if (last !== undefined && now - last < WRITE_WARN_MS) {
            return;
          }
          yield* Ref.set(lastWarn, now);
          yield* Effect.logWarning({ event: "shadow_store_write_failed", reason: error.reason });
        });

      const save = (input: ShadowSaveInput) => {
        if (!usesLocalShadow(settings.localMode)) {
          return Effect.void;
        }
        const record = toShadow(input);
        const path = shadowPath(dataDir, input.at);
        return Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(path), { recursive: true });
            await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
          },
          catch: (error) =>
            new ShadowStoreWriteError({
              reason: error instanceof Error ? error.message : "shadow_write_failed",
            }),
        }).pipe(Effect.catchTag("ShadowStoreWriteError", logWriteError));
      };

      return { save };
    }),
  );

export const ShadowStoreLive = makeShadowStore();
