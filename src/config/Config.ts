import { Context, Data, Effect, Layer, Schema, SchemaIssue, SchemaTransformation } from "effect";

export const PREFIX = "AI_RECEPTION" as const;

const defaultDahuaCodes =
  "StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman";

const integerFrom = (pattern: RegExp) =>
  Schema.String.check(Schema.isPattern(pattern)).pipe(
    Schema.decodeTo(Schema.Int, SchemaTransformation.numberFromString),
  );

const positiveInt = integerFrom(/^[1-9]\d*$/);

const nonNegativeInt = integerFrom(/^(?:0|[1-9]\d*)$/);

const anyInt = integerFrom(/^(?:0|-?[1-9]\d*)$/);

const httpPort = positiveInt.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })));

const httpUrl = Schema.URLFromString.pipe(
  Schema.refine(
    (url): url is URL =>
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "",
    { message: "Expected an http or https URL" },
  ),
);

const detectionMode = Schema.Literals(["edge", "fallback"]);

const logLevel = Schema.Literals(["debug", "info", "warning", "error"]);

const secret = (label: string) => Schema.RedactedFromValue(Schema.NonEmptyString, { label });

const isTimeZone = (value: string): value is string => {
  try {
    Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const timeZoneName = Schema.NonEmptyString.pipe(
  Schema.refine(isTimeZone, { message: "Expected an IANA time zone" }),
);

const settingsShape = {
  dahuaUrl: httpUrl,
  dahuaUser: Schema.NonEmptyString,
  dahuaPassword: secret("dahuaPassword"),
  dahuaCodes: Schema.NonEmptyString.pipe(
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
  telegramBotToken: secret("telegramBotToken"),
  telegramChatId: anyInt,
  tz: timeZoneName.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("Europe/Warsaw")),
  ),
  httpPort: httpPort.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed(8080))),
  logLevel: logLevel.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed("info"))),
};

export const SettingsSchema = Schema.Struct(settingsShape);

export type Settings = Schema.Schema.Type<typeof SettingsSchema>;

const fieldSuffix = {
  dahuaUrl: "DAHUA_URL",
  dahuaUser: "DAHUA_USER",
  dahuaPassword: "DAHUA_PASSWORD",
  dahuaCodes: "DAHUA_CODES",
  dahuaChannel: "DAHUA_CHANNEL",
  detectionMode: "DETECTION_MODE",
  waitSeconds: "WAIT_SECONDS",
  emptySeconds: "EMPTY_SECONDS",
  reminderSeconds: "REMINDER_SECONDS",
  maxReminders: "MAX_REMINDERS",
  telegramBotToken: "TELEGRAM_BOT_TOKEN",
  telegramChatId: "TELEGRAM_CHAT_ID",
  tz: "TZ",
  httpPort: "HTTP_PORT",
  logLevel: "LOG_LEVEL",
} as const satisfies Record<keyof typeof settingsShape, string>;

const suffixByField = new Map<string, string>(Object.entries(fieldSuffix));

const readEnvRecord = (env: {
  readonly [key: string]: string | undefined;
}): { readonly [key: string]: string } => {
  const record: { [key: string]: string } = {};
  for (const [field, suffix] of Object.entries(fieldSuffix)) {
    const value = env[`${PREFIX}_${suffix}`];
    if (value !== undefined) {
      record[field] = value;
    }
  }
  return record;
};

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly keys: ReadonlyArray<string>;
  readonly message: string;
}> {
  static readonly is = (u: unknown): u is ConfigError =>
    typeof u === "object" && u !== null && "_tag" in u && u._tag === "ConfigError";
}

const toConfigError = (error: Schema.SchemaError): ConfigError => {
  const keys = new Set<string>();
  for (const item of formatIssues(error.issue).issues) {
    const field = item.path?.[0];
    if (typeof field !== "string") {
      continue;
    }
    const suffix = suffixByField.get(field);
    if (suffix === undefined) {
      continue;
    }
    keys.add(`${PREFIX}_${suffix}`);
  }
  const sorted = [...keys].sort();
  return new ConfigError({
    keys: sorted,
    message: `Invalid settings: ${sorted.join(", ")}`,
  });
};

const decodeSettings = Schema.decodeUnknownEffect(SettingsSchema, { errors: "all" });

export const loadSettings = (env: {
  readonly [key: string]: string | undefined;
}): Effect.Effect<Settings, ConfigError> =>
  decodeSettings(readEnvRecord(env)).pipe(Effect.mapError(toConfigError));

export class SettingsConfig extends Context.Service<SettingsConfig, Settings>()("SettingsConfig") {}

export const ConfigLive = Layer.effect(
  SettingsConfig,
  Effect.flatMap(
    Effect.sync(() => process.env),
    loadSettings,
  ),
);
