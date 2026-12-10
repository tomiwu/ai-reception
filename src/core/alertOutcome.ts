import { type FeedbackAction, type OutcomeWeightCurve, outcomeWeight } from "./feedback.ts";
import type { ReceptionState } from "./receptionState.ts";

export type ExplicitAction = Exclude<FeedbackAction, "outcome">;

export type OutcomeEvent =
  | {
      readonly kind: "occupancy";
      readonly at: number;
      readonly guest: boolean;
      readonly staff: boolean;
    }
  | { readonly kind: "state"; readonly at: number; readonly state: ReceptionState }
  | { readonly kind: "explicit"; readonly at: number; readonly action: ExplicitAction }
  | { readonly kind: "window_end"; readonly at: number }
  | { readonly kind: "visit_gone"; readonly at: number };

export type OutcomeDecision =
  | { readonly tag: "pending" }
  | {
      readonly tag: "useful";
      readonly staffArrivalSeconds: number;
      readonly weight: number;
    }
  | { readonly tag: "missed" }
  | { readonly tag: "unknown" }
  | { readonly tag: "skipped" };

export type OutcomeInput = {
  readonly alertStartAt: number;
  readonly windowMs: number;
  readonly weightCurve: OutcomeWeightCurve;
  readonly events: ReadonlyArray<OutcomeEvent>;
};

// The first event in time order that decides gives the one outcome of the alert.
// Staff zone occupied or SERVING: useful. Visit closed as gone: missed.
// An explicit false alert: skipped (no implicit outcome). The window end: unknown.
export const decideAlertOutcome = (input: OutcomeInput): OutcomeDecision => {
  const windowEnd = input.alertStartAt + input.windowMs;
  const useful = (at: number): OutcomeDecision => {
    const staffArrivalSeconds = Math.max(0, (at - input.alertStartAt) / 1_000);
    return {
      tag: "useful",
      staffArrivalSeconds,
      weight: outcomeWeight(staffArrivalSeconds, input.weightCurve),
    };
  };
  const events = input.events
    .filter((event) => event.kind === "window_end" || event.at <= windowEnd)
    .sort((left, right) => left.at - right.at);
  for (const event of events) {
    switch (event.kind) {
      case "explicit":
        if (event.action === "false_alert") {
          return { tag: "skipped" };
        }
        break;
      case "occupancy":
        if (event.staff) {
          return useful(event.at);
        }
        break;
      case "visit_gone":
        return { tag: "missed" };
      case "state":
        if (event.state === "SERVING") {
          return useful(event.at);
        }
        break;
      case "window_end":
        return { tag: "unknown" };
    }
  }
  return { tag: "pending" };
};
