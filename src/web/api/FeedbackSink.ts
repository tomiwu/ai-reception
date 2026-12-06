import { Context, Effect, Layer, Option } from "effect";
import { AlertFrames } from "../../app/AlertFrames.ts";
import { AlertOutcomeService } from "../../app/AlertOutcomeService.ts";
import type { ExplicitAction } from "../../core/alertOutcome.ts";
import type { FeedbackChannel } from "../../core/feedback.ts";
import { buildEvaluatorMarks, humanTruthFromTelegram } from "../../core/evaluationView.ts";
import { EvaluationRatingsStore } from "../../label/EvaluationRatingsStore.ts";
import { findEvaluationRecord } from "../../label/EvaluationStore.ts";
import { SettingsConfig } from "../../config/Config.ts";
import { LabelStore } from "../../label/LabelStore.ts";

// One alert answer from a person. Telegram and the bar app give the same shape.
export type FeedbackPress = {
  readonly alertId: string;
  readonly action: ExplicitAction;
  readonly channel: FeedbackChannel;
  readonly by: string;
  readonly at: number;
};

export interface FeedbackSinkService {
  readonly record: (press: FeedbackPress) => Effect.Effect<void>;
}

export class FeedbackSink extends Context.Service<FeedbackSink, FeedbackSinkService>()(
  "FeedbackSink",
) {}

type HumanLabel = {
  readonly zone: "guest" | "staff";
  readonly verdict: "correct" | "wrong";
  readonly persons: number;
};

// The human labels of one alert frame after a press.
// `false_alert` on a frame with a guest: the error was staff presence, so the staff zone is wrong.
// `false_alert` on a frame without a guest: the guest label is wrong.
// `coming` and `correct_alert` confirm a guest only when the stored label has one or more.
const humanLabelsFor = (
  action: ExplicitAction,
  guestPersons: number,
): ReadonlyArray<HumanLabel> => {
  if (action === "false_alert") {
    return guestPersons >= 1
      ? [{ zone: "staff", verdict: "wrong", persons: 1 }]
      : [{ zone: "guest", verdict: "wrong", persons: 0 }];
  }
  if ((action === "coming" || action === "correct_alert") && guestPersons >= 1) {
    return [{ zone: "guest", verdict: "correct", persons: guestPersons }];
  }
  return [];
};

export const FeedbackSinkLive: Layer.Layer<
  FeedbackSink,
  never,
  LabelStore | AlertFrames | AlertOutcomeService | SettingsConfig
> = Layer.effect(
  FeedbackSink,
  Effect.gen(function* () {
    const labelStore = yield* LabelStore;
    const alertFrames = yield* AlertFrames;
    const outcome = yield* AlertOutcomeService;
    const ratingsStore = yield* Effect.serviceOption(EvaluationRatingsStore);
    const settings = yield* SettingsConfig;
    const dataDir = settings.dataDir ?? "./data";

    const saveEvaluationRating = (press: FeedbackPress, frameId: string, guestPersons: number) =>
      Effect.gen(function* () {
        if (Option.isNone(ratingsStore)) {
          return;
        }
        if (press.action !== "coming" && press.action !== "false_alert") {
          return;
        }
        const record = yield* findEvaluationRecord(dataDir, frameId).pipe(
          Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed(undefined)),
        );
        if (record === undefined) {
          return;
        }
        const truth = humanTruthFromTelegram(press.action, guestPersons);
        yield* ratingsStore.value.save({
          frameId,
          at: press.at,
          truth,
          evaluators: buildEvaluatorMarks(record, truth),
          channel: press.channel,
          by: press.by,
          source: "human_explicit",
        });
      });

    const record = (press: FeedbackPress) =>
      Effect.gen(function* () {
        const frameIds = yield* alertFrames.frameIds(press.alertId);
        yield* labelStore.saveFeedback({ ...press, frameIds, source: "human_explicit" });
        yield* outcome.noteExplicit(press.alertId, press.action);
        for (const frameId of frameIds) {
          const stored = yield* labelStore.read(frameId);
          const guest = stored?.find((label) => label.zone === "guest");
          const guestPersons = guest?.persons ?? 0;
          for (const label of humanLabelsFor(press.action, guestPersons)) {
            yield* labelStore.saveHuman({
              frameId,
              ...label,
              by: press.by,
              source: "human_explicit",
              channel: press.channel,
              at: press.at,
            });
          }
          yield* saveEvaluationRating(press, frameId, guestPersons);
        }
      });

    return { record };
  }),
);

// Only logs the press. For a service with the label store off.
export const FeedbackSinkLogLive: Layer.Layer<FeedbackSink> = Layer.succeed(FeedbackSink, {
  record: ({ alertId, action, channel, by, at }) =>
    Effect.logInfo({ event: "alert_feedback", alertId, action, channel, by, at }),
});
