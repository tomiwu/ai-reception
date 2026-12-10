import {
  Context,
  Data,
  Effect,
  Layer,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
} from "effect";
import {
  Decision1ImageResolutionSchema,
  DecisionQuestionsSchema,
} from "../core/decision1Questions.ts";
import { encodeZoneShape, parseZoneShape, type ZoneShape } from "../core/zones.ts";

export const PREFIX = "AI_RECEPTION" as const;

const integerFrom = (pattern: RegExp) =>
  Schema.String.check(Schema.isPattern(pattern)).pipe(
    Schema.decodeTo(Schema.Int, SchemaTransformation.numberFromString),
  );

const positiveInt = integerFrom(/^[1-9]\d*$/);

const anyInt = integerFrom(/^(?:0|-?[1-9]\d*)$/);

const nonNegativeInt = integerFrom(/^(?:0|[1-9]\d*)$/);

const motionThreshold = nonNegativeInt.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
);

// The YOLOX grid has stride 32. Another input size gives an output that does not decode.
const yoloxInputSize = positiveInt.pipe(Schema.check(Schema.isMultipleOf(32)));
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

const logLevel = Schema.Literals(["debug", "info", "warning", "error"]);

const onOff = Schema.Literals(["off", "on"]);

const localMode = Schema.Literals(["off", "shadow", "on"] as const);

const evaluationStoreMode = Schema.Literals(["off", "on"] as const);

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

export const DEFAULT_DECISION1_MODEL = "gemini-decision-1";

// Values of generationConfig.thinkingConfig.thinkingLevel in the Gemini API.
const geminiThinkingLevel = Schema.Literals(["MINIMAL", "LOW", "MEDIUM", "HIGH"] as const);

export const DEFAULT_GEMINI_THINKING_LEVEL = "MINIMAL";

const confidence = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
);

const secret = (label: string) => Schema.RedactedFromValue(Schema.NonEmptyString, { label });

const clientToken = Schema.RedactedFromValue(
  Schema.String.pipe(Schema.check(Schema.isMinLength(24))),
  { label: "clientToken" },
).pipe(Schema.optional);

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

const RectShape = Schema.Struct({
  _tag: Schema.Literal("Rect"),
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
});

const PolygonShape = Schema.Struct({
  _tag: Schema.Literal("Polygon"),
  points: Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
});

const ZoneShapeSchema = Schema.Union([RectShape, PolygonShape]);

const zoneShapeFromText = Schema.NonEmptyString.pipe(
  Schema.decodeTo(
    ZoneShapeSchema,
    SchemaTransformation.makeTransformation({
      decode: SchemaGetter.transformEffect((text: string) =>
        Effect.gen(function* () {
          const parsed = parseZoneShape(text);
          if (parsed._tag === "Err") {
            return yield* Effect.fail(
              new SchemaIssue.InvalidValue({ message: parsed.error.message }),
            );
          }
          return parsed.shape;
        }),
      ),
      encode: SchemaGetter.transform((shape: ZoneShape) => encodeZoneShape(shape)),
    }),
  ),
);

const telegramChatIdList = Schema.String.pipe(
  Schema.decodeTo(Schema.NonEmptyArray(anyInt), {
    decode: SchemaGetter.transformEffect((text: string) => {
      const [first, ...rest] = text
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      return first === undefined
        ? Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a Telegram chat id" }))
        : Effect.succeed<readonly [string, ...Array<string>]>([first, ...rest]);
    }),
    encode: SchemaGetter.transform((parts: ReadonlyArray<string>) => parts.join(",")),
  }),
);

const settingsShape = {
  dahuaUrl: httpUrl,
  dahuaUser: Schema.NonEmptyString,
  dahuaPassword: secret("dahuaPassword"),
  dahuaChannel: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(1)),
  ),
  frameSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(2)),
  ),
  snapshotTimeoutSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(10)),
  ),
  waitSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(10)),
  ),
  visitGoneSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(180)),
  ),
  visitReopenCooldownSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(120)),
  ),
  reminderSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(60)),
  ),
  maxReminders: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(5)),
  ),
  cameraStaleSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(30)),
  ),
  telegramBotToken: secret("telegramBotToken"),
  // A comma list of chat ids. The first id is the main chat.
  telegramChatIds: telegramChatIdList,
  // An unset list uses telegramChatIds. Read the lists with telegramAlertChats and telegramReviewChats.
  telegramAlertChatIds: telegramChatIdList.pipe(Schema.optional),
  telegramReviewChatIds: telegramChatIdList.pipe(Schema.optional),
  tz: timeZoneName.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("Europe/Warsaw")),
  ),
  httpPort: httpPort.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed(8080))),
  logLevel: logLevel.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed("info"))),
  guestZone: zoneShapeFromText,
  staffZone: zoneShapeFromText.pipe(Schema.optional),
  cropMaxSide: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(512)),
  ),
  geminiApiKey: secret("geminiApiKey"),
  geminiModel: Schema.NonEmptyString.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_GEMINI_MODEL)),
  ),
  geminiThinkingLevel: geminiThinkingLevel.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_GEMINI_THINKING_LEVEL)),
  ),
  geminiBaseUrl: httpUrl.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(
      Effect.succeed(new URL("https://generativelanguage.googleapis.com")),
    ),
  ),
  decision1Model: Schema.NonEmptyString.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_DECISION1_MODEL)),
  ),
  decision1MaxCallsPerMinute: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(30)),
  ),
  decision1MaxCallsPerDay: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(10_000)),
  ),
  decision1ImageResolution: Decision1ImageResolutionSchema.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("medium" as const)),
  ),
  decision1Questions: Schema.fromJsonString(DecisionQuestionsSchema).pipe(Schema.optional),
  llmTimeoutSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(15)),
  ),
  motionGate: onOff.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("off" as const)),
  ),
  motionThreshold: motionThreshold.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(6)),
  ),
  maxLabelAgeSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(60)),
  ),
  llmMaxCallsPerMinute: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(12)),
  ),
  occupiedFrames: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(2)),
  ),
  emptyFrames: positiveInt.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed(2))),
  staffMinConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.2)),
  ),
  minConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.5)),
  ),
  dataDir: Schema.NonEmptyString.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("./data")),
  ),
  labelStore: Schema.Literals(["all", "labelled", "off"] as const).pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("all" as const)),
  ),
  labelStoreDays: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(30)),
  ),
  frameStoreDays: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(7)),
  ),
  dataMaxGb: positiveInt.pipe(Schema.optional, Schema.withDecodingDefaultType(Effect.succeed(20))),
  // Tests may set this directly. It is not loaded from the environment.
  dataMaxBytes: positiveInt.pipe(Schema.optional),
  telegramSnapshot: onOff.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("off" as const)),
  ),
  telegramReview: onOff.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("off" as const)),
  ),
  reviewMaxPerHour: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(6)),
  ),
  reviewLowConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.7)),
  ),
  reviewSamplePerDay: nonNegativeInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(4)),
  ),
  personFilter: onOff.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("off" as const)),
  ),
  personModelPath: Schema.NonEmptyString.pipe(Schema.optional),
  personInputSize: yoloxInputSize.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(640)),
  ),
  personOnnxThreads: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(2)),
  ),
  personStaffCropMargin: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.05)),
  ),
  personMinConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.5)),
  ),
  faceBlur: onOff.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("on" as const)),
  ),
  faceModelPath: Schema.NonEmptyString.pipe(Schema.optional),
  faceMinConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.6)),
  ),
  llmSampleSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(900)),
  ),
  llmMaxCallsPerDay: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(500)),
  ),
  localMode: localMode.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("off" as const)),
  ),
  localMinConfidence: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.8)),
  ),
  localModelDir: Schema.NonEmptyString.pipe(Schema.optional),
  clientToken,
  alertGeminiRetrySeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(120)),
  ),
  outcomeWindowSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(300)),
  ),
  outcomeWeightFullSeconds: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(60)),
  ),
  outcomeWeightMin: confidence.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.2)),
  ),
  evaluationStore: evaluationStoreMode.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed("on" as const)),
  ),
  evaluationStoreDays: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(30)),
  ),
  evaluationStoreMaxRows: nonNegativeInt.pipe(Schema.optional),
  dashboardAdminPassword: secret("dashboardAdminPassword").pipe(Schema.optional),
  dashboardLoginMaxFailuresPerMinute: positiveInt.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(5)),
  ),
};

export const SettingsSchema = Schema.Struct(settingsShape);

export type Settings = Schema.Schema.Type<typeof SettingsSchema>;

export const telegramAlertChats = (settings: Settings): Settings["telegramChatIds"] =>
  settings.telegramAlertChatIds ?? settings.telegramChatIds;

export const telegramReviewChats = (settings: Settings): Settings["telegramChatIds"] =>
  settings.telegramReviewChatIds ?? settings.telegramChatIds;

export const usesLocalShadow = (mode: Settings["localMode"]): boolean =>
  mode === "shadow" || mode === "on";

export const usesLocalForState = (mode: Settings["localMode"]): boolean => mode === "on";

const fieldSuffix = {
  dahuaUrl: "DAHUA_URL",
  dahuaUser: "DAHUA_USER",
  dahuaPassword: "DAHUA_PASSWORD",
  dahuaChannel: "DAHUA_CHANNEL",
  frameSeconds: "FRAME_SECONDS",
  snapshotTimeoutSeconds: "SNAPSHOT_TIMEOUT_SECONDS",
  waitSeconds: "WAIT_SECONDS",
  visitGoneSeconds: "VISIT_GONE_SECONDS",
  visitReopenCooldownSeconds: "VISIT_REOPEN_COOLDOWN_SECONDS",
  reminderSeconds: "REMINDER_SECONDS",
  maxReminders: "MAX_REMINDERS",
  cameraStaleSeconds: "CAMERA_STALE_SECONDS",
  telegramBotToken: "TELEGRAM_BOT_TOKEN",
  telegramChatIds: "TELEGRAM_CHAT_ID",
  telegramAlertChatIds: "TELEGRAM_ALERT_CHAT_IDS",
  telegramReviewChatIds: "TELEGRAM_REVIEW_CHAT_IDS",
  tz: "TZ",
  httpPort: "HTTP_PORT",
  logLevel: "LOG_LEVEL",
  guestZone: "GUEST_ZONE",
  staffZone: "STAFF_ZONE",
  cropMaxSide: "CROP_MAX_SIDE",
  geminiApiKey: "GEMINI_API_KEY",
  geminiModel: "GEMINI_MODEL",
  geminiThinkingLevel: "GEMINI_THINKING_LEVEL",
  geminiBaseUrl: "GEMINI_BASE_URL",
  decision1Model: "DECISION1_MODEL",
  decision1MaxCallsPerMinute: "DECISION1_MAX_CALLS_PER_MINUTE",
  decision1MaxCallsPerDay: "DECISION1_MAX_CALLS_PER_DAY",
  decision1ImageResolution: "DECISION1_IMAGE_RESOLUTION",
  decision1Questions: "DECISION1_QUESTIONS_JSON",
  llmTimeoutSeconds: "LLM_TIMEOUT_SECONDS",
  motionGate: "MOTION_GATE",
  motionThreshold: "MOTION_THRESHOLD",
  maxLabelAgeSeconds: "MAX_LABEL_AGE_SECONDS",
  llmMaxCallsPerMinute: "LLM_MAX_CALLS_PER_MINUTE",
  occupiedFrames: "OCCUPIED_FRAMES",
  emptyFrames: "EMPTY_FRAMES",
  staffMinConfidence: "STAFF_MIN_CONFIDENCE",
  minConfidence: "MIN_CONFIDENCE",
  dataDir: "DATA_DIR",
  labelStore: "LABEL_STORE",
  labelStoreDays: "LABEL_STORE_DAYS",
  frameStoreDays: "FRAME_STORE_DAYS",
  dataMaxGb: "DATA_MAX_GB",
  telegramSnapshot: "SNAPSHOT",
  telegramReview: "TELEGRAM_REVIEW",
  reviewMaxPerHour: "REVIEW_MAX_PER_HOUR",
  reviewLowConfidence: "REVIEW_LOW_CONFIDENCE",
  reviewSamplePerDay: "REVIEW_SAMPLE_PER_DAY",
  personFilter: "PERSON_FILTER",
  personModelPath: "PERSON_MODEL_PATH",
  personInputSize: "PERSON_INPUT_SIZE",
  personOnnxThreads: "PERSON_ONNX_THREADS",
  personStaffCropMargin: "PERSON_STAFF_CROP_MARGIN",
  personMinConfidence: "PERSON_MIN_CONFIDENCE",
  faceBlur: "FACE_BLUR",
  faceModelPath: "FACE_MODEL_PATH",
  faceMinConfidence: "FACE_MIN_CONFIDENCE",
  llmSampleSeconds: "LLM_SAMPLE_SECONDS",
  llmMaxCallsPerDay: "LLM_MAX_CALLS_PER_DAY",
  localMode: "LOCAL_MODE",
  localMinConfidence: "LOCAL_MIN_CONFIDENCE",
  localModelDir: "LOCAL_MODEL_DIR",
  clientToken: "CLIENT_TOKEN",
  alertGeminiRetrySeconds: "ALERT_GEMINI_RETRY_SECONDS",
  outcomeWindowSeconds: "OUTCOME_WINDOW_SECONDS",
  outcomeWeightFullSeconds: "OUTCOME_WEIGHT_FULL_SECONDS",
  outcomeWeightMin: "OUTCOME_WEIGHT_MIN",
  evaluationStore: "EVALUATION_STORE",
  evaluationStoreDays: "EVALUATION_STORE_DAYS",
  evaluationStoreMaxRows: "EVALUATION_STORE_MAX_ROWS",
  dashboardAdminPassword: "DASHBOARD_ADMIN_PASSWORD",
  dashboardLoginMaxFailuresPerMinute: "DASHBOARD_LOGIN_MAX_FAILURES_PER_MINUTE",
} as const satisfies Record<Exclude<keyof typeof settingsShape, "dataMaxBytes">, string>;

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

// Issue 118 replaced this key with `VISIT_GONE_SECONDS`. The service ignores it.
const replacedKeys = [
  { key: `${PREFIX}_EMPTY_SECONDS`, replacement: `${PREFIX}_VISIT_GONE_SECONDS` },
] as const;

const warnReplacedKeys = (env: { readonly [key: string]: string | undefined }) =>
  Effect.forEach(
    replacedKeys.filter(({ key }) => env[key] !== undefined),
    (item) => Effect.logWarning({ event: "config_key_replaced", ...item }),
    { discard: true },
  );

export const loadSettings = (env: {
  readonly [key: string]: string | undefined;
}): Effect.Effect<Settings, ConfigError> =>
  decodeSettings(readEnvRecord(env)).pipe(
    Effect.mapError(toConfigError),
    Effect.tap(() => warnReplacedKeys(env)),
  );

export class SettingsConfig extends Context.Service<SettingsConfig, Settings>()("SettingsConfig") {}

export const ConfigLive = Layer.effect(
  SettingsConfig,
  Effect.flatMap(
    Effect.sync(() => process.env),
    loadSettings,
  ),
);
