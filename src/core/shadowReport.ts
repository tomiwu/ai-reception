import { Schema } from "effect";
import type { ShadowReport, ShadowZoneMetrics } from "./shadowMetrics.ts";
import { RECEPTION_STATE_ORDER } from "./shadowRecord.ts";

const CountCells = Schema.Struct({
  "0": Schema.Int,
  "1": Schema.Int,
  "2+": Schema.Int,
});

const ShadowZoneMetricsSchema = Schema.Struct({
  count: Schema.Int,
  agreementRate: Schema.Finite,
  precision1Plus: Schema.Finite,
  recall1Plus: Schema.Finite,
  f11Plus: Schema.Finite,
  confusion: Schema.Struct({
    matrix: Schema.Struct({
      "0": CountCells,
      "1": CountCells,
      "2+": CountCells,
    }),
  }),
});

export const ModelReportSchema = Schema.Struct({
  frames: Schema.Int,
  guestWaitingOccupiedRecall: Schema.Finite,
  states: Schema.Array(
    Schema.Struct({
      state: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"] as const),
      zones: Schema.Struct({
        guest: Schema.optional(ShadowZoneMetricsSchema),
        staff: Schema.optional(ShadowZoneMetricsSchema),
      }),
    }),
  ),
});

const fixed = (value: number): string => value.toFixed(4);

const table = (rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

const zoneRow = (state: string, zone: string, metrics: ShadowZoneMetrics) => [
  state,
  zone,
  String(metrics.count),
  fixed(metrics.agreementRate),
  fixed(metrics.precision1Plus),
  fixed(metrics.recall1Plus),
  fixed(metrics.f11Plus),
];

export const formatShadowTable = (report: ShadowReport): string => {
  const header = ["state", "zone", "count", "agree", "prec_1+", "recall_1+", "f1_1+"];
  const rows: Array<Array<string>> = [header];
  for (const state of RECEPTION_STATE_ORDER) {
    const block = report.states.find((item) => item.state === state);
    if (block === undefined) {
      continue;
    }
    for (const zone of ["guest", "staff"] as const) {
      const metrics = block.zones[zone];
      if (metrics !== undefined) {
        rows.push(zoneRow(state, zone, metrics));
      }
    }
  }
  return `${table(rows)}\nguest_waiting_guest_recall_1+ ${fixed(report.guestWaitingOccupiedRecall)}`;
};

export const shadowSummaryLine = (report: ShadowReport, agreementRate: number): string =>
  `shadow_frames ${report.frames} shadow_agreement_rate ${fixed(agreementRate)} guest_waiting_guest_recall_1+ ${fixed(report.guestWaitingOccupiedRecall)}`;

const zoneJson = (metrics: ShadowZoneMetrics | undefined) =>
  metrics === undefined
    ? undefined
    : {
        count: metrics.count,
        agreementRate: metrics.agreementRate,
        precision1Plus: metrics.precision1Plus,
        recall1Plus: metrics.recall1Plus,
        f11Plus: metrics.f11Plus,
        confusion: metrics.confusion,
      };

export const shadowReportJson = (report: ShadowReport) => ({
  frames: report.frames,
  guestWaitingOccupiedRecall: report.guestWaitingOccupiedRecall,
  states: report.states.map((block) => {
    const guest = zoneJson(block.zones.guest);
    const staff = zoneJson(block.zones.staff);
    return {
      state: block.state,
      zones: {
        ...(guest === undefined ? {} : { guest }),
        ...(staff === undefined ? {} : { staff }),
      },
    };
  }),
});
