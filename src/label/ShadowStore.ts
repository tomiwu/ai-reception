import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Option, Ref, Schema } from "effect";
import type { ReceptionState } from "../core/receptionState.ts";
import { ShadowRecordSchema, type ShadowRecord, zonesAgree } from "../core/shadowRecord.ts";
import { utcDayKey } from "../core/utcDay.ts";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import type { GatedZoneLabel } from "./GatedLabeler.ts";
import type { PersonFilterResult } from "../core/personFilter.ts";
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
};

export class ShadowStore extends Context.Service<
  ShadowStore,
  {
    readonly save: (input: ShadowSaveInput) => Effect.Effect<void>;
  }
>()("ShadowStore") {}

const shadowPath = (dataDir: string, at: number) => join(dataDir, utcDayKey(at), "shadow.jsonl");

const decodeShadowLine = Schema.decodeUnknownOption(Schema.fromJsonString(ShadowRecordSchema));

export const readShadowRecords = (
  dataDir: string,
  fromDay?: string,
  toDay?: string,
): Effect.Effect<ReadonlyArray<ShadowRecord>, ShadowStoreWriteError> =>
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
    const rows: Array<ShadowRecord> = [];
    for (const day of inRange) {
      const path = join(dataDir, day, "shadow.jsonl");
      const text = yield* labelStoreFs
        .readText(path)
        .pipe(Effect.mapError((error) => new ShadowStoreWriteError({ reason: error.reason })));
      if (text === undefined) {
        continue;
      }
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const decoded = decodeShadowLine(trimmed);
        if (Option.isSome(decoded)) {
          rows.push(decoded.value);
        }
      }
    }
    return rows;
  });

const toShadow = (input: ShadowSaveInput): ShadowRecord => {
  const llm = input.llm.map((label) => ({
    zone: label.zone,
    persons: label.persons,
    confidence: label.confidence,
    model: label.model,
    reused: label.reused,
  }));
  const local = input.local?.map((label) => ({
    zone: label.zone,
    persons: label.persons,
    confidence: label.confidence,
    model: label.model,
  }));
  const agreeGuest =
    local === undefined
      ? false
      : zonesAgree(
          llm.find((label) => label.zone === "guest") ?? {
            zone: "guest",
            persons: 0,
            confidence: 0,
            model: "",
          },
          local.find((label) => label.zone === "guest"),
        );
  const staffLlm = llm.find((label) => label.zone === "staff");
  const staffLocal = local?.find((label) => label.zone === "staff");
  const agreeStaff =
    staffLlm === undefined
      ? undefined
      : staffLocal === undefined
        ? false
        : zonesAgree(staffLlm, staffLocal);
  return {
    frameId: input.frameId,
    at: input.at,
    receptionState: input.receptionState,
    llm,
    ...(local === undefined ? {} : { local }),
    agree: { guest: agreeGuest, ...(agreeStaff === undefined ? {} : { staff: agreeStaff }) },
    periodicSample: input.filter?.periodicSample ?? false,
    personFilterSkip: input.filter?.decision === "skip_empty",
  };
};

const shadowActive = (settings: Settings): boolean =>
  settings.localMode === "shadow" || settings.localMode === "on";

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
        if (!shadowActive(settings)) {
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
