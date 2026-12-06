import { Clock, Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { LiveOperatorSettings } from "../config/LiveOperatorSettings.ts";
import {
  decision1AlertDecision,
  LIVE_ALERT_EVALUATOR_DECISION1,
} from "../core/operatorSettings.ts";
import { Decision1Labeler } from "../label/gemini/Decision1Labeler.ts";
import { trimLlmCallTimes } from "../core/personFilter.ts";
import { configuredZones } from "../core/zones.ts";
import type { Frame } from "../frames/FrameSource.ts";
import { ImageOps } from "../frames/ImageOps.ts";
import { FaceBlur } from "../label/FaceBlur.ts";
import { Labeler, type ZoneLabel } from "../label/Labeler.ts";
import { PersonDetector } from "../label/PersonDetector.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";

// "Send": Gemini sees a guest and no staff on the alert photo.
// "Blocked": Gemini answered, but not with a guest and no staff. Do not send the alert now.
// "Fallback": no answer from Gemini. Send the alert as before this check.
export type AlertPhotoConfirmOutcome =
  | { readonly _tag: "Send" }
  | { readonly _tag: "Blocked" }
  | { readonly _tag: "Fallback"; readonly reason: string };

export class AlertPhotoConfirm extends Context.Service<
  AlertPhotoConfirm,
  {
    readonly confirm: (photo: Frame, visitId: string) => Effect.Effect<AlertPhotoConfirmOutcome>;
  }
>()("AlertPhotoConfirm") {}

const personsIn = (labels: ReadonlyArray<ZoneLabel>, zone: ZoneLabel["zone"]): number =>
  labels.find((item) => item.zone === zone)?.persons ?? 0;

export const AlertPhotoConfirmLive: Layer.Layer<
  AlertPhotoConfirm,
  never,
  | SettingsConfig
  | LiveOperatorSettings
  | Decision1Labeler
  | Labeler
  | FaceBlur
  | PersonDetector
  | ReceptionStateService
  | ImageOps
> = Layer.effect(
  AlertPhotoConfirm,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const liveOperator = yield* LiveOperatorSettings;
    const decision1 = yield* Decision1Labeler;
    const labeler = yield* Labeler;
    const faceBlur = yield* FaceBlur;
    const detector = yield* PersonDetector;
    const reception = yield* ReceptionStateService;
    const imageOps = yield* ImageOps;
    const zones = configuredZones(settings);
    const cropMaxSide = settings.cropMaxSide ?? 512;
    const maxCallsPerDay = settings.llmMaxCallsPerDay ?? 500;
    // Start times of the alert-photo calls in the last 24 hours.
    const callTimesRef = yield* Ref.make<ReadonlyArray<number>>([]);

    // The same face-blurred zone crops as the frame pipeline sends.
    const llmCropsOf = (photo: Frame) =>
      Effect.gen(function* () {
        const crops = yield* Effect.forEach(
          zones,
          ({ zone, shape }) =>
            imageOps.crop({ jpeg: photo.jpeg, zone, shape, at: photo.at, maxSide: cropMaxSide }),
          { concurrency: "unbounded" },
        );
        const boxes = yield* detector
          .detect(photo.jpeg)
          .pipe(Effect.catchTag("PersonDetectorError", () => Effect.succeed([])));
        return yield* faceBlur.llmCrops({ frameJpeg: photo.jpeg, crops, personBoxes: boxes });
      });

    const confirmWithDecision1 = (photo: Frame, visitId: string) =>
      Effect.gen(function* () {
        const operator = yield* liveOperator.snapshot();
        const thresholds = operator.thresholds ?? { noulYesMin: 0.5 };
        const questions = operator.decision1Questions ?? [];
        const boxes = yield* detector
          .detect(photo.jpeg)
          .pipe(Effect.catchTag("PersonDetectorError", () => Effect.succeed([])));
        const result = yield* decision1.evaluate(photo.jpeg, boxes);
        if (!result.ok) {
          yield* Effect.logInfo({
            event: "alert_blocked_by_decision1",
            visitId,
            reason: result.reason,
          });
          return { _tag: "Blocked" } as const;
        }
        const decision = decision1AlertDecision(
          questions,
          result.answers.map((answer) => ({ questionId: answer.questionId, noul: answer.noul })),
          thresholds,
        );
        if (decision === "send") {
          return { _tag: "Send" } as const;
        }
        yield* Effect.logInfo({
          event: "alert_blocked_by_decision1",
          visitId,
          reason: decision === "incomplete" ? "incomplete" : "gate",
        });
        return { _tag: "Blocked" } as const;
      });

    const confirm = (photo: Frame, visitId: string) =>
      Effect.gen(function* () {
        const operator = yield* liveOperator.snapshot();
        if (operator.liveAlertEvaluator === LIVE_ALERT_EVALUATOR_DECISION1) {
          return yield* confirmWithDecision1(photo, visitId);
        }
        const now = yield* Clock.currentTimeMillis;
        const callTimes = trimLlmCallTimes(yield* Ref.get(callTimesRef), now);
        if (callTimes.length >= maxCallsPerDay) {
          return { _tag: "Fallback", reason: "daily_quota" } as const;
        }
        const crops = yield* llmCropsOf(photo);
        // A failed call also uses the daily budget.
        yield* Ref.set(callTimesRef, [...callTimes, now]);
        const labels = (yield* labeler.label(crops)).map((item) => ({ ...item, at: photo.at }));
        const guest = personsIn(labels, "guest");
        const staff = personsIn(labels, "staff");
        yield* Effect.logInfo({
          event: "alert_confirm",
          visitId,
          guest,
          staff,
          alertConfirmCalls24h: callTimes.length + 1,
        });
        if (guest >= 1 && staff < 1) {
          return { _tag: "Send" } as const;
        }
        // A fresh Gemini label. Thus staff=1 marks staff present, as on any other frame.
        yield* reception.observe(
          labels.map((item) => ({ ...item, reused: false, source: "llm" as const })),
        );
        return { _tag: "Blocked" } as const;
      }).pipe(
        Effect.catch((error) => Effect.succeed({ _tag: "Fallback", reason: error._tag } as const)),
      );

    return { confirm };
  }),
);

// Sends every alert without an extra LLM call. For tests of the visit flow only.
export const AlertPhotoConfirmPassLive: Layer.Layer<AlertPhotoConfirm> = Layer.succeed(
  AlertPhotoConfirm,
  { confirm: () => Effect.succeed({ _tag: "Send" }) },
);
