import { Context, Effect, Layer, Ref } from "effect";
import { isOpenVisit, type VisitState } from "../core/visit.ts";
import { VisitStateStore } from "./VisitStateStore.ts";

export class VisitNotifyGate extends Context.Service<VisitNotifyGate, Ref.Ref<VisitState>>()(
  "VisitNotifyGate",
) {}

// The visit state starts from the saved file, or `Idle`.
export const VisitNotifyGateLive: Layer.Layer<VisitNotifyGate, never, VisitStateStore> =
  Layer.effect(
    VisitNotifyGate,
    Effect.gen(function* () {
      const loaded = yield* (yield* VisitStateStore).load();
      if (loaded === undefined) {
        return yield* Ref.make<VisitState>({ _tag: "Idle" });
      }
      const { state } = loaded;
      yield* Effect.logInfo({
        event: "visit_restored",
        visitId: isOpenVisit(state) ? state.visitId : undefined,
        stateTag: state._tag,
        reason: "restart",
      });
      return yield* Ref.make(state);
    }),
  );

export const VisitNotifyGateMemory = Layer.effect(
  VisitNotifyGate,
  Ref.make<VisitState>({ _tag: "Idle" }),
);
