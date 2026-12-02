import { Context, Layer, Ref } from "effect";
import type { VisitState } from "../core/visit.ts";

export class VisitNotifyGate extends Context.Service<VisitNotifyGate, Ref.Ref<VisitState>>()(
  "VisitNotifyGate",
) {}

export const VisitNotifyGateLive: Layer.Layer<VisitNotifyGate> = Layer.effect(
  VisitNotifyGate,
  Ref.make<VisitState>({ _tag: "Idle" }),
);
