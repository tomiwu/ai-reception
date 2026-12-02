import { Context, Effect, Layer } from "effect";
import type { FeedbackBody } from "./schemas.ts";

export type FeedbackRecord = FeedbackBody & {
  readonly alertId: string;
  readonly source: "human_explicit";
  readonly channel: "bar_app";
  readonly by: string;
};

export interface FeedbackSinkService {
  readonly record: (entry: FeedbackRecord) => Effect.Effect<void>;
}

export class FeedbackSink extends Context.Service<FeedbackSink, FeedbackSinkService>()(
  "FeedbackSink",
) {}

export const FeedbackSinkLogLive: Layer.Layer<FeedbackSink> = Layer.succeed(FeedbackSink, {
  record: (entry) =>
    Effect.logInfo({
      event: "bar_app_feedback",
      alertId: entry.alertId,
      action: entry.action,
      client: entry.client,
      at: entry.at,
    }),
});
