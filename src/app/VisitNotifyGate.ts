import { Context, type Effect, Layer, Ref } from "effect";
import type { VisitState } from "../core/visit.ts";

export type VisitNotifyGateSnapshot = {
  readonly visitId: string | undefined;
  readonly sendReminders: boolean;
};

const snapshotOf = (state: VisitState): VisitNotifyGateSnapshot => {
  if (state._tag !== "Waiting") {
    return { visitId: undefined, sendReminders: false };
  }
  if (state.acknowledged || state.served || state.cameraStale) {
    return { visitId: state.visitId, sendReminders: false };
  }
  return { visitId: state.visitId, sendReminders: true };
};

export class VisitNotifyGate extends Context.Service<
  VisitNotifyGate,
  Ref.Ref<VisitNotifyGateSnapshot>
>()("VisitNotifyGate") {}

export const VisitNotifyGateLive: Layer.Layer<VisitNotifyGate> = Layer.effect(
  VisitNotifyGate,
  Ref.make<VisitNotifyGateSnapshot>({ visitId: undefined, sendReminders: false }),
);

export const updateVisitNotifyGate = (
  gate: Ref.Ref<VisitNotifyGateSnapshot>,
  state: VisitState,
): Effect.Effect<void> => Ref.set(gate, snapshotOf(state));
