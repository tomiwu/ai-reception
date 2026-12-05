import { Context, Effect, Layer } from "effect";
import { AlertFrames } from "../../app/AlertFrames.ts";
import { AlertOutcomeService } from "../../app/AlertOutcomeService.ts";
import type { ExplicitAction } from "../../core/alertOutcome.ts";
import type { FeedbackChannel } from "../../core/feedback.ts";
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

// The guest label of an alert frame after a press.
// `false_alert` with a guest in the photo records staff-zone wrong, not guest persons=0.
// `coming` and `correct_alert` confirm a guest only when the stored label has one or more.
const guestLabelFor = (
  action: ExplicitAction,
  storedPersons: number | undefined,
): { readonly verdict: "correct" | "wrong"; readonly persons: number } | undefined => {
  if (action === "false_alert") {
    if ((storedPersons ?? 0) >= 1) {
      return undefined;
    }
    return { verdict: "wrong", persons: 0 };
  }
  if ((action === "coming" || action === "correct_alert") && (storedPersons ?? 0) >= 1) {
    return { verdict: "correct", persons: storedPersons ?? 1 };
  }
  return undefined;
};

export const FeedbackSinkLive: Layer.Layer<
  FeedbackSink,
  never,
  LabelStore | AlertFrames | AlertOutcomeService
> = Layer.effect(
  FeedbackSink,
  Effect.gen(function* () {
    const labelStore = yield* LabelStore;
    const alertFrames = yield* AlertFrames;
    const outcome = yield* AlertOutcomeService;

    const record = (press: FeedbackPress) =>
      Effect.gen(function* () {
        const frameIds = yield* alertFrames.frameIds(press.alertId);
        yield* labelStore.saveFeedback({ ...press, frameIds, source: "human_explicit" });
        yield* outcome.noteExplicit(press.alertId, press.action);
        for (const frameId of frameIds) {
          const stored = yield* labelStore.read(frameId);
          const guest = stored?.find((label) => label.zone === "guest");
          const guestLabel = guestLabelFor(press.action, guest?.persons);
          if (guestLabel !== undefined) {
            yield* labelStore.saveHuman({
              frameId,
              zone: "guest",
              ...guestLabel,
              by: press.by,
              source: "human_explicit",
              channel: press.channel,
              at: press.at,
            });
          }
          if (press.action === "false_alert" && (guest?.persons ?? 0) >= 1) {
            yield* labelStore.saveHuman({
              frameId,
              zone: "staff",
              verdict: "wrong",
              persons: 1,
              by: press.by,
              source: "human_explicit",
              channel: press.channel,
              at: press.at,
            });
          }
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
