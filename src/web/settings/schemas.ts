import { Schema } from "effect";
import {
  OperatorSettingsVersionKindSchema,
  OperatorSettingsWriteSchema,
} from "../../core/operatorSettings.ts";

export const DashboardLoginBodySchema = Schema.Struct({
  password: Schema.String,
});

export const DashboardSaveBodySchema = Schema.Struct({
  settings: OperatorSettingsWriteSchema,
  note: Schema.optional(Schema.String),
});

export const DashboardRollbackBodySchema = Schema.Struct({
  versionId: Schema.String,
  note: Schema.optional(Schema.String),
});

export const DashboardSettingsApiSchema = Schema.Struct({
  writable: Schema.Boolean,
  authenticated: Schema.Boolean,
  live: Schema.Unknown,
  versions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      createdAt: Schema.Number,
      kind: OperatorSettingsVersionKindSchema,
      note: Schema.optional(Schema.String),
      rollbackFrom: Schema.optional(Schema.String),
    }),
  ),
});
