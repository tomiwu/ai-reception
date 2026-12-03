export type Visit = {
  readonly visitId: string;
  readonly startedAtMillis: number;
};

export type NotifierEditKind =
  | { readonly _tag: "Coming"; readonly name: string; readonly atMillis: number }
  | { readonly _tag: "GuestLeft"; readonly waitedSeconds: number }
  | { readonly _tag: "Serving"; readonly waitedSeconds: number }
  | { readonly _tag: "CameraUnavailable" }
  | { readonly _tag: "FalseAlarm" };
