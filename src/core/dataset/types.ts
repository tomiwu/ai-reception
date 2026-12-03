import type { LabelSource } from "../labelMerge.ts";
import type { Zone } from "../zones.ts";

export type DatasetSplit = "train" | "val" | "test";

export type DatasetClass = "empty" | "person";

export type CountDatasetClass = "0" | "1" | "2+";

export type ManifestClass = DatasetClass | CountDatasetClass;

export type ExportClassScheme = "binary" | "count";

export type AlertOutcome = "useful" | "missed";

// The implicit outcome of the alert of a frame (R25).
export type AlertFeedback = {
  readonly outcome: AlertOutcome;
  readonly staffArrivalSeconds: number | undefined;
  readonly outcomeWeight: number | undefined;
};

export type ManifestRow = {
  readonly path: string;
  readonly zone: Zone;
  readonly split: DatasetSplit;
  readonly class: ManifestClass;
  readonly persons: number;
  readonly labelSource: LabelSource;
  readonly llmPersons: number | "";
  readonly llmConfidence: number | "";
  readonly model: string;
  readonly at: number;
  readonly frameId: string;
  readonly alertOutcome: AlertOutcome | "";
  readonly staffArrivalSeconds: number | "";
  readonly outcomeWeight: number | "";
  readonly falseAlarm: "yes" | "";
  readonly sampleWeight: number | "";
};

export type ExportRatios = {
  readonly train: number;
  readonly val: number;
  readonly test: number;
};

export type ExportSelection = {
  readonly zones: ReadonlySet<Zone>;
  readonly fromAt: number | undefined;
  readonly toAt: number | undefined;
  readonly minConfidence: number;
  readonly humanOnly: boolean;
  readonly includeReused: boolean;
  readonly includeImplicitTrain: boolean;
  readonly includeImplicitVal: boolean;
};

export type ExportCropInput = {
  readonly frameId: string;
  readonly at: number;
  readonly zone: Zone;
  readonly mergedPersons: number;
  readonly labelSource: LabelSource;
  readonly llmPersons: number | undefined;
  readonly llmConfidence: number | undefined;
  readonly llmReused: boolean | undefined;
  readonly model: string | undefined;
  readonly alert: AlertFeedback | undefined;
  readonly falseAlarm?: boolean;
  readonly sampleWeight?: number;
};

export type SummaryCounts = {
  readonly byZoneSplitClass: ReadonlyArray<readonly [string, number]>;
  readonly byZoneSplitSource: ReadonlyArray<readonly [string, number]>;
  readonly models: ReadonlyArray<string>;
  readonly dateFrom: number | undefined;
  readonly dateTo: number | undefined;
  readonly total: number;
};

export type TruthMode = "explicit" | "human";

export type PredictionRow = {
  readonly path: string;
  readonly class: DatasetClass;
  readonly confidence: number;
};
