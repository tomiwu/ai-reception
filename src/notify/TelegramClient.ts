import { Context, Data, Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { SettingsConfig } from "../config/Config.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";

export const InlineKeyboardMarkupSchema = Schema.Struct({
  inline_keyboard: Schema.Array(
    Schema.Array(
      Schema.Struct({
        text: Schema.String,
        callback_data: Schema.String,
      }),
    ),
  ),
});

const MessageSchema = Schema.Struct({
  message_id: Schema.Number,
});

const UpdateSchema = Schema.Struct({
  update_id: Schema.Number,
  callback_query: Schema.optional(Schema.Unknown),
});

const TelegramFailureBodySchema = Schema.Struct({
  ok: Schema.Literal(false),
  error_code: Schema.Number,
  description: Schema.String,
  parameters: Schema.optional(
    Schema.Struct({
      retry_after: Schema.optional(Schema.Number),
    }),
  ),
});

type TelegramFailureBody = Schema.Schema.Type<typeof TelegramFailureBodySchema>;

const decodeFailureBody = Schema.decodeUnknownEffect(TelegramFailureBodySchema, {
  errors: "all",
});

export class TelegramError extends Data.TaggedError("TelegramError")<{
  readonly method: string;
  readonly status: number;
  readonly description: string;
}> {
  static readonly is = (value: unknown): value is TelegramError =>
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    value._tag === "TelegramError";
}

export type SendMessageInput = {
  readonly text: string;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
};

export type EditMessageTextInput = {
  readonly messageId: number;
  readonly text: string;
};

export type AnswerCallbackQueryInput = {
  readonly callbackQueryId: string;
};

export type GetUpdatesInput = {
  readonly offset?: number;
};

export interface TelegramClientService {
  readonly sendMessage: (
    input: SendMessageInput,
  ) => Effect.Effect<{ readonly messageId: number }, TelegramError>;
  readonly editMessageText: (input: EditMessageTextInput) => Effect.Effect<void, TelegramError>;
  readonly answerCallbackQuery: (
    input: AnswerCallbackQueryInput,
  ) => Effect.Effect<void, TelegramError>;
  readonly getUpdates: (
    input: GetUpdatesInput,
  ) => Effect.Effect<ReadonlyArray<{ readonly updateId: number }>, TelegramError>;
}

export class TelegramClient extends Context.Service<TelegramClient, TelegramClientService>()(
  "TelegramClient",
) {}

const maxAttempts = 5;

const backoffDuration = (attemptIndex: number): Duration.Duration =>
  Duration.seconds(2 ** Math.min(attemptIndex - 1, 4));

const methodUrl = (apiBase: string, token: string, method: string): string =>
  `${apiBase}/bot${token}/${method}`;

const parseFailureBody = (bodyText: string): Effect.Effect<TelegramFailureBody | undefined> =>
  Effect.gen(function* () {
    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      return undefined;
    }
    return yield* decodeFailureBody(json).pipe(
      Effect.match({
        onFailure: () => undefined,
        onSuccess: (value) => value,
      }),
    );
  });

const parseJsonText = (text: string): unknown | null => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const decodeTelegramResult = <S extends Schema.ConstraintDecoder<unknown, never>>(
  method: string,
  status: number,
  schema: S,
) => {
  const decode = Schema.decodeUnknownEffect(schema, { errors: "all" });
  return (result: unknown): Effect.Effect<S["Type"], TelegramError> =>
    decode(result).pipe(
      Effect.mapError(
        () =>
          new TelegramError({
            method,
            status,
            description: "Invalid Telegram API response",
          }),
      ),
    );
};

const shouldRetry = (
  httpStatus: number,
  failure: TelegramFailureBody | undefined,
): { readonly retry: boolean; readonly retryAfterSeconds: number | undefined } => {
  const errorCode = failure?.error_code ?? httpStatus;
  if (errorCode === 429) {
    return {
      retry: true,
      retryAfterSeconds: failure?.parameters?.retry_after ?? 1,
    };
  }
  if (httpStatus === 0 || httpStatus >= 500 || errorCode >= 500) {
    return { retry: true, retryAfterSeconds: undefined };
  }
  if (httpStatus >= 400 && httpStatus < 500) {
    return { retry: false, retryAfterSeconds: undefined };
  }
  if (failure !== undefined && failure.error_code >= 400 && failure.error_code < 500) {
    return { retry: false, retryAfterSeconds: undefined };
  }
  return { retry: false, retryAfterSeconds: undefined };
};

type AttemptOutcome<A> =
  | { readonly _tag: "Ok"; readonly value: A }
  | {
      readonly _tag: "Retry";
      readonly failure?: TelegramFailureBody;
      readonly httpStatus: number;
      readonly description: string;
    };

const makeTelegramClient = (
  apiBase: string,
): Effect.Effect<TelegramClientService, never, HttpClient.HttpClient | SettingsConfig> =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const http = yield* HttpClient.HttpClient;
    const token = Redacted.value(settings.telegramBotToken);
    const chatId = settings.telegramChatId;

    const callMethod = <A>(
      method: string,
      body: Record<string, unknown>,
      decodeResult: (result: unknown) => Effect.Effect<A, TelegramError>,
    ): Effect.Effect<A, TelegramError> => {
      const url = methodUrl(apiBase, token, method);

      const runOnce = (): Effect.Effect<AttemptOutcome<A>, TelegramError> =>
        Effect.gen(function* () {
          const request = HttpClientRequest.post(url).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyJsonUnsafe(body),
          );

          const httpResponse = yield* http.execute(request).pipe(
            Effect.match({
              onFailure: () => null,
              onSuccess: (value) => value,
            }),
          );

          if (httpResponse === null) {
            return {
              _tag: "Retry" as const,
              httpStatus: 0,
              description: "Network error",
            } satisfies AttemptOutcome<A>;
          }

          const bodyText = yield* httpResponse.text.pipe(
            Effect.mapError(
              () =>
                new TelegramError({
                  method,
                  status: httpResponse.status,
                  description: "Failed to read response body",
                }),
            ),
          );

          if (httpResponse.status >= 200 && httpResponse.status < 300) {
            const parsedUnknown = parseJsonText(bodyText);
            if (parsedUnknown === null) {
              return yield* Effect.fail(
                new TelegramError({
                  method,
                  status: httpResponse.status,
                  description: "Invalid Telegram API response",
                }),
              );
            }

            const failureOption =
              Schema.decodeUnknownOption(TelegramFailureBodySchema)(parsedUnknown);
            const failureCheck = Option.isSome(failureOption) ? failureOption.value : undefined;

            if (failureCheck !== undefined) {
              const decision = shouldRetry(httpResponse.status, failureCheck);
              if (!decision.retry) {
                return yield* Effect.fail(
                  new TelegramError({
                    method,
                    status: failureCheck.error_code,
                    description: failureCheck.description,
                  }),
                );
              }
              const retry: AttemptOutcome<A> = {
                _tag: "Retry",
                failure: failureCheck,
                httpStatus: httpResponse.status,
                description: failureCheck.description,
              };
              return retry;
            }

            const resultUnknown =
              typeof parsedUnknown === "object" &&
              parsedUnknown !== null &&
              "result" in parsedUnknown
                ? parsedUnknown.result
                : undefined;
            if (resultUnknown === undefined) {
              return yield* Effect.fail(
                new TelegramError({
                  method,
                  status: httpResponse.status,
                  description: "Invalid Telegram API response",
                }),
              );
            }

            const value = yield* decodeResult(resultUnknown);
            return { _tag: "Ok" as const, value } satisfies AttemptOutcome<A>;
          }

          const failure = yield* parseFailureBody(bodyText);
          const description = failure?.description ?? bodyText.slice(0, 200);
          const decision = shouldRetry(httpResponse.status, failure);
          if (!decision.retry) {
            return yield* Effect.fail(
              new TelegramError({
                method,
                status: failure?.error_code ?? httpResponse.status,
                description,
              }),
            );
          }
          return failure === undefined
            ? ({
                _tag: "Retry" as const,
                httpStatus: httpResponse.status,
                description,
              } satisfies AttemptOutcome<A>)
            : ({
                _tag: "Retry" as const,
                failure,
                httpStatus: httpResponse.status,
                description,
              } satisfies AttemptOutcome<A>);
        }) as Effect.Effect<AttemptOutcome<A>, TelegramError>;

      const attempt = (attemptIndex: number): Effect.Effect<A, TelegramError> =>
        Effect.gen(function* () {
          const outcome = yield* runOnce();
          if (outcome._tag === "Ok") {
            return outcome.value;
          }
          if (attemptIndex >= maxAttempts) {
            return yield* Effect.fail(
              new TelegramError({
                method,
                status: outcome.failure?.error_code ?? outcome.httpStatus,
                description: outcome.description,
              }),
            );
          }
          const decision = shouldRetry(outcome.httpStatus, outcome.failure);
          const delay =
            decision.retryAfterSeconds !== undefined
              ? Duration.seconds(decision.retryAfterSeconds)
              : backoffDuration(attemptIndex);
          yield* Effect.sleep(delay);
          return yield* attempt(attemptIndex + 1);
        });

      return attempt(1);
    };

    return {
      sendMessage: (input) =>
        callMethod(
          "sendMessage",
          {
            chat_id: chatId,
            text: input.text,
            ...(input.replyMarkup === undefined ? {} : { reply_markup: input.replyMarkup }),
          },
          decodeTelegramResult("sendMessage", 200, MessageSchema),
        ).pipe(Effect.map((message) => ({ messageId: message.message_id }))),

      editMessageText: (input) =>
        callMethod(
          "editMessageText",
          {
            chat_id: chatId,
            message_id: input.messageId,
            text: input.text,
          },
          decodeTelegramResult("editMessageText", 200, Schema.Boolean),
        ).pipe(Effect.asVoid),

      answerCallbackQuery: (input) =>
        callMethod(
          "answerCallbackQuery",
          {
            callback_query_id: input.callbackQueryId,
          },
          decodeTelegramResult("answerCallbackQuery", 200, Schema.Boolean),
        ).pipe(Effect.asVoid),

      getUpdates: (input) =>
        callMethod(
          "getUpdates",
          {
            timeout: 30,
            ...(input.offset === undefined ? {} : { offset: input.offset }),
            allowed_updates: ["callback_query"],
          },
          decodeTelegramResult("getUpdates", 200, Schema.Array(UpdateSchema)),
        ).pipe(Effect.map((updates) => updates.map((update) => ({ updateId: update.update_id })))),
    };
  });

export const makeTelegramClientLayer = (
  apiBase = TELEGRAM_API_BASE,
): Layer.Layer<TelegramClient, never, HttpClient.HttpClient | SettingsConfig> =>
  Layer.effect(TelegramClient, makeTelegramClient(apiBase));
