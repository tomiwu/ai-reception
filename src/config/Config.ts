import { ConfigProvider, Context, Data, Effect, Layer, Schema, type SchemaIssue } from "effect";

export const PREFIX = "AI_RECEPTION" as const;

const defaultDahuaCodes =
  "StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman";

const positiveInt = Schema.NumberFromString.pipe(
  Schema.decodeTo(Schema.Int),
  Schema.check(Schema.isGreaterThan(0, { message: "Expected a positive integer" })),
);

const nonNegativeInt = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Natural));

const httpUrl = Schema.URLFromString.pipe(
  Schema.refine((url): url is URL => url.protocol === "http:" || url.protocol === "https:", {
    message: "Expected an http or https URL",
  }),
);

const detectionMode = Schema.Literals(["edge", "fallback"]);

const logLevel = Schema.Literals(["debug", "info", "warning", "error"]);

export const SettingsSchema = Schema.Struct({
  dahuaUrl: httpUrl,
  dahuaUser: Schema.String,
  dahuaPassword: Schema.RedactedFromValue(Schema.String, { label: "dahuaPassword" }),
  dahuaCodes: Schema.String.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(defaultDahuaCodes)),
  ),
  dahuaChannel: nonNegativeInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0)),
  ),
  detectionMode: detectionMode.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("edge")),
  ),
  waitSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(10)),
  ),
  emptySeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(15)),
  ),
  reminderSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(60)),
  ),
  maxReminders: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(5)),
  ),
  telegramBotToken: Schema.RedactedFromValue(Schema.String, { label: "telegramBotToken" }),
  telegramChatId: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
  httpPort: positiveInt.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed(8080))),
  logLevel: logLevel.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed("info"))),
});

export type Settings = Schema.Schema.Type<typeof SettingsSchema>;

const snakeToCamel = (input: string): string => {
  const parts = input.toLowerCase().split("_");
  const head = parts[0] ?? "";
  const tail = parts.slice(1).map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`);
  return [head, ...tail].join("");
};

export const envRecordFromPrefix = (
  env: Record<string, string | undefined>,
): Record<string, string> => {
  const prefix = `${PREFIX}_`;
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(prefix) || value === undefined) {
      continue;
    }
    const field = snakeToCamel(key.slice(prefix.length));
    record[field] = value;
  }
  return record;
};

const camelToEnvSuffix = (field: string): string =>
  field.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase();

const fieldToEnvKey = (field: string): string => `${PREFIX}_${camelToEnvSuffix(field)}`;

const collectEnvKeys = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey> = [],
): Array<string> => {
  switch (issue._tag) {
    case "Pointer":
      return collectEnvKeys(issue.issue, [...path, ...issue.path]);
    case "Composite":
      return issue.issues.flatMap((child) => collectEnvKeys(child, path));
    case "AnyOf":
      return issue.issues.flatMap((child) => collectEnvKeys(child, path));
    case "Filter":
    case "Encoding":
      return collectEnvKeys(issue.issue, path);
    default: {
      if (path.length === 0) {
        return [];
      }
      const field = String(path[path.length - 1]);
      return [fieldToEnvKey(field)];
    }
  }
};

const uniqueSortedKeys = (keys: ReadonlyArray<string>): Array<string> => [...new Set(keys)].sort();

const formatConfigMessage = (keys: ReadonlyArray<string>): string =>
  `Invalid settings: ${keys.join(", ")}`;

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly keys: ReadonlyArray<string>;
  readonly message: string;
}> {
  static readonly is = (u: unknown): u is ConfigError =>
    typeof u === "object" && u !== null && "_tag" in u && u._tag === "ConfigError";
}

const mapSchemaFailure = (error: Schema.SchemaError): ConfigError => {
  const keys = uniqueSortedKeys(collectEnvKeys(error.issue));
  return new ConfigError({
    keys,
    message: formatConfigMessage(keys),
  });
};

/** Builds a `ConfigProvider` for tests and tools that use Effect `Config` elsewhere. */
export const settingsProvider = (
  env: Record<string, string | undefined>,
): ConfigProvider.ConfigProvider => ConfigProvider.fromUnknown(envRecordFromPrefix(env));

const decodeSettings = Schema.decodeUnknownEffect(SettingsSchema, { errors: "all" });

export const loadSettings = (
  env: Record<string, string | undefined>,
): Effect.Effect<Settings, ConfigError, never> =>
  decodeSettings(envRecordFromPrefix(env)).pipe(Effect.mapError(mapSchemaFailure));

export class SettingsConfig extends Context.Service<SettingsConfig, Settings>()("SettingsConfig") {}

export const ConfigLive = Layer.effect(
  SettingsConfig,
  loadSettings(process.env as Record<string, string | undefined>),
);
