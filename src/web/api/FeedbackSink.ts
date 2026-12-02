import { Context, Effect, Layer } from "effect";
import type { FeedbackBody } from "./schemas.ts";

export type FeedbackRecord = FeedbackBody & {
  readonly alertId: string;
  readonly source: "human_explicit";
  readonly channel: "bar_app";
};

export interface FeedbackSinkService {
  readonly record: (entry: FeedbackRecord) => Effect.Effect<void>;
}

export class FeedbackSink extends Context.Service<FeedbackSink, FeedbackSinkService>()(
  "FeedbackSink",
) {}

// Logs the press. The real store comes with the feedback issue.
export const FeedbackSinkLogLive: Layer.Layer<FeedbackSink> = Layer.succeed(FeedbackSink, {
  record: ({ alertId, action, client, at }) =>
    Effect.logInfo({ event: "bar_app_feedback", alertId, action, client, at }),
});
