import { Context, Effect, Layer } from "effect";
import { AlertOutcomeService } from "../../app/AlertOutcomeService.ts";
import { AlertFrames } from "../../app/AlertFrames.ts";
import type { FeedbackAction, StoredFeedback } from "../../core/feedback.ts";
import { LabelStore } from "../../label/LabelStore.ts";

export type FeedbackPress = {
  readonly alertId: string;
  readonly action: Exclude<FeedbackAction, "outcome">;
  readonly channel: StoredFeedback["channel"];
  readonly by: string;
  readonly at: number;
};

export interface FeedbackSinkService {
  readonly record: (entry: FeedbackPress) => Effect.Effect<void>;
}

export class FeedbackSink extends Context.Service<FeedbackSink, FeedbackSinkService>()(
  "FeedbackSink",
) {}

const guestLabelForPress = (
  action: FeedbackPress["action"],
  llmPersons: number | undefined,
): { readonly persons: number; readonly verdict: "correct" | "wrong" } | undefined => {
  if (action === "false_alert") {
    return { persons: 0, verdict: "wrong" };
  }
  if (action === "coming" || action === "correct_alert") {
    if (llmPersons === undefined || llmPersons < 1) {
      return undefined;
    }
    return { persons: 1, verdict: "correct" };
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

    const record = (entry: FeedbackPress) =>
      Effect.gen(function* () {
        const frameIds = yield* alertFrames.takeFrameIds(entry.alertId);
        const at = entry.at;
        const line: StoredFeedback = {
          alertId: entry.alertId,
          frameIds: [...frameIds],
          action: entry.action,
          source: "human_explicit",
          channel: entry.channel,
          by: entry.by,
          at,
        };
        yield* labelStore.saveFeedback(line);
        yield* outcome.noteExplicit(entry.alertId, entry.action);
        for (const frameId of frameIds) {
          const merged = yield* labelStore.read(frameId);
          const guest = merged?.find((label) => label.zone === "guest");
          const target = guestLabelForPress(entry.action, guest?.persons);
          if (target === undefined) {
            continue;
          }
          yield* labelStore.saveHuman({
            frameId,
            zone: "guest",
            verdict: target.verdict,
            persons: target.persons,
            by: entry.by,
            source: "human_explicit",
            channel: entry.channel,
            at,
          });
        }
      });

    return { record };
  }),
);

export const FeedbackSinkLogLive: Layer.Layer<FeedbackSink> = Layer.succeed(FeedbackSink, {
  record: ({ alertId, action, by, at, channel }) =>
    Effect.logInfo({ event: "bar_app_feedback", alertId, action, by, at, channel }),
});
