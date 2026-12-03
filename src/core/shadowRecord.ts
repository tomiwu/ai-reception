import { Schema } from "effect";
import { personsToCountClass } from "./dataset/class.ts";
import type { CountDatasetClass } from "./dataset/types.ts";
import type { HumanStoredLabel } from "./labelMerge.ts";
import type { ReceptionState } from "./receptionState.ts";
import type { Zone } from "./zones.ts";

export const ShadowZoneSnapshotSchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  confidence: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  model: Schema.String,
  reused: Schema.optional(Schema.Boolean),
});

export type ShadowZoneSnapshot = Schema.Schema.Type<typeof ShadowZoneSnapshotSchema>;

export const ShadowRecordSchema = Schema.Struct({
  frameId: Schema.String,
  at: Schema.Number,
  receptionState: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"] as const),
  llm: Schema.Array(ShadowZoneSnapshotSchema),
  local: Schema.optional(Schema.Array(ShadowZoneSnapshotSchema)),
  agree: Schema.Struct({
    guest: Schema.Boolean,
    staff: Schema.optional(Schema.Boolean),
  }),
  periodicSample: Schema.Boolean,
  personFilterSkip: Schema.Boolean,
  chosen: Schema.optional(Schema.Literals(["local", "llm", "llm_fallback"] as const)),
});

export type ShadowRecord = Schema.Schema.Type<typeof ShadowRecordSchema>;

// Human labels are not in the jsonl line. The report reader attaches them.
export type ShadowRecordView = ShadowRecord & {
  readonly human?: ReadonlyArray<HumanStoredLabel>;
};

export const countClassOf = (persons: number): CountDatasetClass => personsToCountClass(persons);

export const zonesAgree = (
  llm: ShadowZoneSnapshot,
  local: ShadowZoneSnapshot | undefined,
): boolean =>
  local === undefined ? false : countClassOf(llm.persons) === countClassOf(local.persons);

export const labelOf = (
  labels: ReadonlyArray<ShadowZoneSnapshot>,
  zone: Zone,
): ShadowZoneSnapshot | undefined => labels.find((label) => label.zone === zone);

export const onePlus = (persons: number): boolean => persons >= 1;

export const RECEPTION_STATE_ORDER: ReadonlyArray<ReceptionState> = [
  "GUEST_WAITING",
  "EMPTY",
  "STAFF_ONLY",
  "SERVING",
];
