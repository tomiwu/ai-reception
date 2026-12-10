import { Context, Effect, Layer, Ref } from "effect";
import type { VisitState } from "../core/visit.ts";
import { VisitStateStore } from "./VisitStateStore.ts";

export class VisitNotifyGate extends Context.Service<VisitNotifyGate, Ref.Ref<VisitState>>()(
  "VisitNotifyGate",
) {}

export const VisitNotifyGateLive: Layer.Layer<VisitNotifyGate, never, VisitStateStore> =
  Layer.effect(
    VisitNotifyGate,
    Effect.gen(function* () {
      const store = yield* VisitStateStore;
      const loaded = yield* store.load();
      if (loaded === undefined) {
        return yield* Ref.make<VisitState>({ _tag: "Idle" });
      }
      const state = loaded.state;
      const visitId =
        state._tag === "Waiting" || state._tag === "Leaving" ? state.visitId : undefined;
      yield* Effect.logInfo({
        event: "visit_restored",
        visitId,
        stateTag: state._tag,
      });
      return yield* Ref.make(state);
    }),
  );

export const VisitNotifyGateMemory = Layer.effect(
  VisitNotifyGate,
  Ref.make<VisitState>({ _tag: "Idle" }),
);
