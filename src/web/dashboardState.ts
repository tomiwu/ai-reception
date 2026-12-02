import { Clock, Effect, Schema } from "effect";
import { ReceptionStateService } from "../app/ReceptionStateService.ts";
import type { ReceptionState } from "../core/receptionState.ts";
import { FrameStreamStatusService } from "../frames/FrameStreamStatus.ts";
import { GatedLabeler } from "../label/GatedLabeler.ts";
import { ZoneLabelSchema } from "../label/Labeler.ts";

export const ZoneChangeEventSchema = Schema.Struct({
  at: Schema.Number,
  zone: Schema.Literals(["guest", "staff"] as const),
  change: Schema.Literals(["occupied", "empty"] as const),
  state: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"] as const),
});

export const DashboardStateSchema = Schema.Struct({
  state: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"] as const),
  since: Schema.NullOr(Schema.Number),
  waitSeconds: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  guest: Schema.Boolean,
  staff: Schema.Boolean,
  lastFrameAt: Schema.NullOr(Schema.Number),
  lastLabels: Schema.Array(ZoneLabelSchema),
  llmCallsLastHour: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  recent: Schema.Array(ZoneChangeEventSchema),
});

export type DashboardState = Schema.Schema.Type<typeof DashboardStateSchema>;

export const HealthResponseSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  camera: Schema.Literals(["ok", "failing"] as const),
  labeler: Schema.Literals(["ok", "failing"] as const),
});

export type HealthResponse = Schema.Schema.Type<typeof HealthResponseSchema>;

const labelFields = (label: DashboardState["lastLabels"][number]) => ({
  zone: label.zone,
  persons: label.persons,
  confidence: label.confidence,
  model: label.model,
  at: label.at,
});

export const buildDashboardState = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  const frameStatus = yield* FrameStreamStatusService;
  const gated = yield* GatedLabeler;
  const now = yield* Clock.currentTimeMillis;
  const snap = yield* reception.current;
  const frame = yield* frameStatus.snapshot;
  const labeler = yield* gated.health;
  const since = snap.guestWaitStart ?? null;
  const waitSeconds =
    snap.guestWaitStart === undefined
      ? 0
      : Math.max(0, Math.floor((now - snap.guestWaitStart) / 1_000));
  return {
    state: snap.state satisfies ReceptionState,
    since,
    waitSeconds,
    guest: snap.guest,
    staff: snap.staff,
    lastFrameAt: frame.lastFrameAt ?? null,
    lastLabels: snap.lastLabels.map(labelFields),
    llmCallsLastHour: labeler.llmCallsLastHour,
    recent: snap.recentChanges.map((event) => ({
      at: event.at,
      zone: event.zone,
      change: event.change,
      state: event.state,
    })),
  } satisfies DashboardState;
});

export const buildHealthResponse = Effect.gen(function* () {
  const frameStatus = yield* FrameStreamStatusService;
  const gated = yield* GatedLabeler;
  const frame = yield* frameStatus.snapshot;
  const labeler = yield* gated.health;
  return {
    status: "ok",
    camera: frame.status,
    labeler: labeler.status,
  } satisfies HealthResponse;
});
