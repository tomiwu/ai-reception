import type { FeedbackAction } from "./feedback.ts";
import { type OutcomeWeightCurve, outcomeWeight } from "./feedback.ts";
import type { ReceptionState } from "./receptionState.ts";

export type OutcomeEvent =
  | {
      readonly kind: "occupancy";
      readonly at: number;
      readonly guest: boolean;
      readonly staff: boolean;
    }
  | { readonly kind: "state"; readonly at: number; readonly state: ReceptionState }
  | {
      readonly kind: "explicit";
      readonly at: number;
      readonly action: Exclude<FeedbackAction, "outcome">;
    }
  | { readonly kind: "window_end"; readonly at: number };

export type OutcomeDecision =
  | { readonly tag: "pending" }
  | {
      readonly tag: "useful";
      readonly staffArrivalSeconds: number;
      readonly weight: number;
    }
  | { readonly tag: "missed" }
  | { readonly tag: "unknown" }
  | { readonly tag: "skipped"; readonly reason: "false_alert" };

export type OutcomeInput = {
  readonly alertStartAt: number;
  readonly windowMs: number;
  readonly weightCurve: OutcomeWeightCurve;
  readonly events: ReadonlyArray<OutcomeEvent>;
};

const usefulAt = (
  alertStartAt: number,
  at: number,
  weightCurve: OutcomeWeightCurve,
): Extract<OutcomeDecision, { readonly tag: "useful" }> => {
  const staffArrivalSeconds = Math.max(0, (at - alertStartAt) / 1_000);
  return {
    tag: "useful",
    staffArrivalSeconds,
    weight: outcomeWeight(staffArrivalSeconds, weightCurve),
  };
};

// One outcome per alert. Staff zone occupied or SERVING is useful. Guest empty with no staff is missed.
export const decideAlertOutcome = (input: OutcomeInput): OutcomeDecision => {
  const windowEnd = input.alertStartAt + input.windowMs;
  const sorted = [...input.events].sort((left, right) => left.at - right.at);
  let useful: OutcomeDecision | undefined;

  for (const event of sorted) {
    if (event.at > windowEnd) {
      continue;
    }
    if (event.kind === "explicit" && event.action === "false_alert") {
      return { tag: "skipped", reason: "false_alert" };
    }
    if (useful !== undefined) {
      continue;
    }
    if (event.kind === "occupancy" && event.staff) {
      useful = usefulAt(input.alertStartAt, event.at, input.weightCurve);
      continue;
    }
    if (event.kind === "state" && event.state === "SERVING") {
      useful = usefulAt(input.alertStartAt, event.at, input.weightCurve);
      continue;
    }
    if (event.kind === "occupancy" && !event.guest && !event.staff) {
      return { tag: "missed" };
    }
  }

  if (useful !== undefined) {
    return useful;
  }

  const windowEnded = sorted.some((event) => event.kind === "window_end" && event.at >= windowEnd);
  return windowEnded ? { tag: "unknown" } : { tag: "pending" };
};
