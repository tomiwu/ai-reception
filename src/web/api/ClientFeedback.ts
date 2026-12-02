import { Context, Effect, Layer, Queue, Stream } from "effect";
import type { AcknowledgeEvent } from "../../app/VisitMachine.ts";

export interface ClientFeedbackService {
  readonly acknowledges: Stream.Stream<AcknowledgeEvent>;
  readonly dismisses: Stream.Stream<AcknowledgeEvent>;
  readonly sendAcknowledge: (event: AcknowledgeEvent) => Effect.Effect<void>;
  readonly sendDismiss: (event: AcknowledgeEvent) => Effect.Effect<void>;
}

export class ClientFeedback extends Context.Service<ClientFeedback, ClientFeedbackService>()(
  "ClientFeedback",
) {}

export const ClientFeedbackLive: Layer.Layer<ClientFeedback> = Layer.effect(
  ClientFeedback,
  Effect.gen(function* () {
    const ackQueue = yield* Queue.unbounded<AcknowledgeEvent>();
    const dismissQueue = yield* Queue.unbounded<AcknowledgeEvent>();
    return {
      acknowledges: Stream.fromQueue(ackQueue),
      dismisses: Stream.fromQueue(dismissQueue),
      sendAcknowledge: (event) => Queue.offer(ackQueue, event),
      sendDismiss: (event) => Queue.offer(dismissQueue, event),
    };
  }),
);
