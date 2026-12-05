import { Clock, Context, Data, Effect, Layer, Ref } from "effect";
import { type Settings, SettingsConfig, usesLocalForState } from "../config/Config.ts";
import { trimLlmCallTimes } from "../core/personFilter.ts";
import type { Frame } from "../frames/FrameSource.ts";
import { FaceBlur } from "../label/FaceBlur.ts";
import { Labeler, type LabelerError, type ZoneLabel } from "../label/Labeler.ts";
import { LocalClassifier } from "../label/LocalClassifier.ts";
import { PersonDetector } from "../label/PersonDetector.ts";
import { ImageOps, type ZoneCrop } from "../frames/ImageOps.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { configuredZones } from "../core/zones.ts";
import type { ObservedZoneLabel } from "./ReceptionStateService.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";

const DAY_MS = 86_400_000;

export type AlertPhotoConfirmOutcome =
  | { readonly _tag: "Send"; readonly labels: ReadonlyArray<ZoneLabel> }
  | { readonly _tag: "Blocked"; readonly labels: ReadonlyArray<ZoneLabel> }
  | { readonly _tag: "Fallback" };

export class AlertPhotoConfirmError extends Data.TaggedError("AlertPhotoConfirmError")<{
  readonly reason: string;
}> {}

export interface AlertPhotoConfirmService {
  readonly confirm: (
    photo: Frame,
    visitId: string,
    startedAt: number,
  ) => Effect.Effect<AlertPhotoConfirmOutcome, AlertPhotoConfirmError>;
  readonly callsLast24h: Effect.Effect<number>;
}

export class AlertPhotoConfirm extends Context.Service<
  AlertPhotoConfirm,
  AlertPhotoConfirmService
>()("AlertPhotoConfirm") {}

const isFallbackError = (error: LabelerError): boolean =>
  error._tag === "LabelerHttpError" ||
  error._tag === "LabelerTimeout" ||
  error._tag === "LabelerBadResponse" ||
  error._tag === "LabelerRateLimited";

const labelsOf = (labels: ReadonlyArray<ZoneLabel>): AlertPhotoConfirmOutcome => {
  const guest = labels.find((item) => item.zone === "guest");
  const staff = labels.find((item) => item.zone === "staff");
  const guestCount = guest?.persons ?? 0;
  const staffCount = staff?.persons ?? 0;
  if (guestCount >= 1 && staffCount < 1) {
    return { _tag: "Send", labels };
  }
  if (staffCount >= 1) {
    return { _tag: "Blocked", labels };
  }
  return { _tag: "Fallback" };
};

const storeZones = (settings: Settings) =>
  settings.staffZone === undefined
    ? { guest: settings.guestZone }
    : { guest: settings.guestZone, staff: settings.staffZone };

export const AlertPhotoConfirmLive: Layer.Layer<
  AlertPhotoConfirm,
  never,
  | SettingsConfig
  | Labeler
  | LocalClassifier
  | FaceBlur
  | PersonDetector
  | ReceptionStateService
  | LabelStore
  | ImageOps
> = Layer.effect(
  AlertPhotoConfirm,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const labeler = yield* Labeler;
    const localClassifier = yield* LocalClassifier;
    const faceBlur = yield* FaceBlur;
    const detector = yield* PersonDetector;
    const reception = yield* ReceptionStateService;
    const labelStore = yield* LabelStore;
    const imageOps = yield* ImageOps;
    const zones = configuredZones(settings);
    const cropMaxSide = settings.cropMaxSide ?? 512;
    const localOn = usesLocalForState(settings.localMode);
    const maxCallsPerDay = settings.llmMaxCallsPerDay ?? 500;
    const retryMs = (settings.alertGeminiRetrySeconds ?? 120) * 1_000;
    const callTimesRef = yield* Ref.make<ReadonlyArray<number>>([]);
    const blockedUntilRef = yield* Ref.make<ReadonlyMap<number, number>>(new Map());

    const recordCall = (at: number) =>
      Ref.update(callTimesRef, (times) => trimLlmCallTimes([...times, at], at));

    const source = localOn ? ("local" as const) : ("llm" as const);

    const persistConfirm = (
      photo: Frame,
      crops: ReadonlyArray<ZoneCrop>,
      labels: ReadonlyArray<ZoneLabel>,
    ) =>
      labelStore.save({
        frame: photo,
        crops,
        labels: labels.map((item) => ({ ...item, reused: false, source })),
        gate: { reason: "alert_confirm" },
        zones: storeZones(settings),
      });

    const observeLabels = (labels: ReadonlyArray<ZoneLabel>, at: number) =>
      reception.observe(
        labels.map(
          (item): ObservedZoneLabel => ({
            ...item,
            at,
            reused: false,
            source,
          }),
        ),
        { staffBoxPresent: false },
      );

    const cropsFor = (photo: Frame) =>
      Effect.forEach(
        zones,
        ({ zone, shape }) =>
          imageOps.crop({
            jpeg: photo.jpeg,
            zone,
            shape,
            at: photo.at,
            maxSide: cropMaxSide,
          }),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.catchTag("ImageDecodeError", (error) =>
          Effect.fail(new AlertPhotoConfirmError({ reason: error.reason })),
        ),
      );

    const confirm = (photo: Frame, visitId: string, startedAt: number) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const blockedUntil = (yield* Ref.get(blockedUntilRef)).get(startedAt);
        if (blockedUntil !== undefined && now < blockedUntil) {
          yield* Effect.logInfo({
            event: "alert_skipped_gemini_cooldown",
            visitId,
            startedAt,
          });
          return { _tag: "Blocked" as const, labels: [] };
        }
        const dailyCalls = trimLlmCallTimes(yield* Ref.get(callTimesRef), now).length;
        if (dailyCalls >= maxCallsPerDay) {
          yield* Effect.logWarning({
            event: "alert_confirm_fallback",
            visitId,
            reason: "daily_quota",
          });
          return { _tag: "Fallback" as const };
        }

        const crops = yield* cropsFor(photo);
        if (localOn) {
          const local = yield* localClassifier
            .label(crops)
            .pipe(Effect.mapError((error) => new AlertPhotoConfirmError({ reason: error.reason })));
          yield* recordCall(now);
          yield* persistConfirm(photo, crops, local);
          const outcome = labelsOf(local);
          if (outcome._tag === "Blocked") {
            yield* observeLabels(local, photo.at);
            yield* Ref.update(blockedUntilRef, (items) =>
              new Map(items).set(startedAt, now + retryMs),
            );
          }
          return outcome;
        }

        const boxes = yield* detector
          .detect(photo.jpeg)
          .pipe(Effect.catchTag("PersonDetectorError", () => Effect.succeed([])));
        const llmCrops = yield* faceBlur
          .llmCrops({ frameJpeg: photo.jpeg, crops, personBoxes: boxes })
          .pipe(Effect.mapError((error) => new AlertPhotoConfirmError({ reason: error.reason })));
        const labeled = yield* Effect.result(labeler.label(llmCrops));
        if (labeled._tag === "Failure") {
          const error = labeled.failure;
          if (!isFallbackError(error)) {
            return yield* Effect.fail(new AlertPhotoConfirmError({ reason: error._tag }));
          }
          yield* Effect.logWarning({
            event: "alert_confirm_fallback",
            visitId,
            reason: error._tag,
          });
          return { _tag: "Fallback" as const };
        }
        const labels = labeled.success.map((item) => ({ ...item, at: photo.at }));
        yield* recordCall(now);
        yield* persistConfirm(photo, crops, labels);
        const outcome = labelsOf(labels);
        if (outcome._tag === "Blocked") {
          yield* observeLabels(labels, photo.at);
          yield* Ref.update(blockedUntilRef, (items) =>
            new Map(items).set(startedAt, now + retryMs),
          );
        }
        return outcome;
      });

    const callsLast24h = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const times = yield* Ref.get(callTimesRef);
      return trimLlmCallTimes(times, now).length;
    });

    return { confirm, callsLast24h };
  }),
);

// Sends every alert without an extra LLM call. For tests of the visit flow only.
export const AlertPhotoConfirmPassLive: Layer.Layer<AlertPhotoConfirm> = Layer.succeed(
  AlertPhotoConfirm,
  {
    confirm: () => Effect.succeed({ _tag: "Send", labels: [] }),
    callsLast24h: Effect.succeed(0),
  },
);

// Always blocks alerts. For regression tests of blocked sequences.
export const AlertPhotoConfirmBlockLive: Layer.Layer<AlertPhotoConfirm> = Layer.succeed(
  AlertPhotoConfirm,
  {
    confirm: () =>
      Effect.succeed({
        _tag: "Blocked",
        labels: [
          { zone: "guest", persons: 1, confidence: 0.9, model: "test", at: 0 },
          { zone: "staff", persons: 1, confidence: 0.9, model: "test", at: 0 },
        ],
      }),
    callsLast24h: Effect.succeed(0),
  },
);
