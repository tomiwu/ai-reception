import { Cause, Context, Data, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { SettingsConfig } from "../config/Config.ts";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const maxAttempts = 5;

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

const CallbackQuerySchema = Schema.Struct({
  id: Schema.String,
  data: Schema.optional(Schema.String),
  from: Schema.optional(
    Schema.Struct({
      first_name: Schema.String,
      username: Schema.optional(Schema.String),
    }),
  ),
  message: Schema.optional(
    Schema.Struct({
      message_id: Schema.Number,
      chat: Schema.Struct({
        id: Schema.Number,
      }),
    }),
  ),
});

const UpdateSchema = Schema.Struct({
  update_id: Schema.Number,
  callback_query: Schema.optional(CallbackQuerySchema),
});

const FailureBodySchema = Schema.Struct({
  ok: Schema.Literal(false),
  error_code: Schema.Number,
  description: Schema.String,
  parameters: Schema.optional(
    Schema.Struct({
      retry_after: Schema.optional(Schema.Number),
    }),
  ),
});

const ResultBodySchema = Schema.Struct({
  result: Schema.Unknown,
});

type FailureBody = Schema.Schema.Type<typeof FailureBodySchema>;
type CallbackQueryBody = Schema.Schema.Type<typeof CallbackQuerySchema>;

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeFailureBody = Schema.decodeUnknownEffect(FailureBodySchema);
const decodeResultBody = Schema.decodeUnknownEffect(ResultBodySchema);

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

class RetryableCall extends Data.TaggedError("RetryableCall")<{
  readonly method: string;
  readonly status: number;
  readonly description: string;
  readonly retryAfterSeconds: number | undefined;
}> {}

type CallError = TelegramError | RetryableCall;

const retrySchedule = Schedule.fromStepWithMetadata(
  Effect.succeed((metadata: Schedule.InputMetadata<CallError>) => {
    const error = metadata.input;
    if (error._tag !== "RetryableCall" || metadata.attempt > maxAttempts - 1) {
      return Cause.done(metadata.attempt);
    }
    const seconds = error.retryAfterSeconds ?? 2 ** (metadata.attempt - 1);
    const step: [number, Duration.Duration] = [metadata.attempt, Duration.seconds(seconds)];
    return Effect.succeed(step);
  }),
);

const invalidResponse = (method: string, status: number): TelegramError =>
  new TelegramError({
    method,
    status,
    description: "Invalid Telegram API response",
  });

const redact = (token: string, text: string): string => {
  const encoded = encodeURIComponent(token);
  const hidden = text.split(token).join("redacted");
  return encoded === token ? hidden : hidden.split(encoded).join("redacted");
};

const toPublicError = (error: CallError): TelegramError =>
  error._tag === "TelegramError"
    ? error
    : new TelegramError({
        method: error.method,
        status: error.status,
        description: error.description,
      });

export type SendMessageInput = {
  readonly text: string;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
};

export type SendPhotoInput = {
  readonly caption: string;
  readonly jpeg: Uint8Array;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
};

export type EditMessageTextInput = {
  readonly messageId: number;
  readonly text: string;
};

export type EditMessageCaptionInput = {
  readonly messageId: number;
  readonly caption: string;
};

export type AnswerCallbackQueryInput = {
  readonly callbackQueryId: string;
  readonly text?: string;
};

export type GetUpdatesInput = {
  readonly offset?: number;
};

export type CallbackQuery = {
  readonly id: string;
  readonly data?: string;
  readonly chatId?: number;
  readonly messageId?: number;
  readonly fromName?: string;
};

export type TelegramUpdate = {
  readonly updateId: number;
  readonly callbackQuery?: CallbackQuery;
};

const tapFromName = (query: CallbackQueryBody): string | undefined => {
  const from = query.from;
  if (from === undefined) {
    return undefined;
  }
  if (from.username !== undefined && from.username.length > 0) {
    return from.username;
  }
  return from.first_name;
};

const callbackQueryFrom = (query: CallbackQueryBody): CallbackQuery => {
  const message = query.message;
  const fromName = tapFromName(query);
  return {
    id: query.id,
    ...(query.data === undefined ? {} : { data: query.data }),
    ...(message === undefined ? {} : { messageId: message.message_id, chatId: message.chat.id }),
    ...(fromName === undefined ? {} : { fromName }),
  };
};

const toUpdate = (update: Schema.Schema.Type<typeof UpdateSchema>): TelegramUpdate => {
  const query = update.callback_query;
  if (query === undefined) {
    return { updateId: update.update_id };
  }
  return { updateId: update.update_id, callbackQuery: callbackQueryFrom(query) };
};

export interface TelegramClientService {
  readonly sendMessage: (
    input: SendMessageInput,
  ) => Effect.Effect<{ readonly messageId: number }, TelegramError>;
  readonly sendPhoto: (
    input: SendPhotoInput,
  ) => Effect.Effect<{ readonly messageId: number }, TelegramError>;
  readonly editMessageText: (input: EditMessageTextInput) => Effect.Effect<void, TelegramError>;
  readonly editMessageCaption: (
    input: EditMessageCaptionInput,
  ) => Effect.Effect<void, TelegramError>;
  readonly answerCallbackQuery: (
    input: AnswerCallbackQueryInput,
  ) => Effect.Effect<void, TelegramError>;
  readonly getUpdates: (
    input: GetUpdatesInput,
  ) => Effect.Effect<ReadonlyArray<TelegramUpdate>, TelegramError>;
}

export class TelegramClient extends Context.Service<TelegramClient, TelegramClientService>()(
  "TelegramClient",
) {}

const methodUrl = (apiBase: string, token: string, method: string): string =>
  `${apiBase}/bot${token}/${method}`;

const makeTelegramClient = (
  apiBase: string,
): Effect.Effect<TelegramClientService, never, HttpClient.HttpClient | SettingsConfig> =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const http = yield* HttpClient.HttpClient;
    const token = Redacted.value(settings.telegramBotToken);
    const chatId = settings.telegramChatId;

    const failureOf = (
      method: string,
      httpStatus: number,
      bodyText: string,
      failure: FailureBody | undefined,
    ): CallError => {
      const status = failure?.error_code ?? httpStatus;
      const description = redact(token, failure?.description ?? bodyText.slice(0, 200));
      if (status === 429) {
        return new RetryableCall({
          method,
          status,
          description,
          retryAfterSeconds: failure?.parameters?.retry_after ?? 1,
        });
      }
      if (httpStatus >= 500 || status >= 500) {
        return new RetryableCall({
          method,
          status,
          description,
          retryAfterSeconds: undefined,
        });
      }
      return new TelegramError({ method, status, description });
    };

    const callMethod = <A>(
      method: string,
      body: unknown,
      decodeResult: (result: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ): Effect.Effect<A, TelegramError> => {
      const runOnce = Effect.gen(function* () {
        const request = yield* HttpClientRequest.bodyJson(
          HttpClientRequest.acceptJson(HttpClientRequest.post(methodUrl(apiBase, token, method))),
          body,
        ).pipe(
          Effect.mapError(
            () =>
              new TelegramError({
                method,
                status: 0,
                description: "Invalid request body",
              }),
          ),
        );

        const response = yield* http.execute(request).pipe(
          Effect.withTracerEnabled(false),
          Effect.mapError(
            () =>
              new RetryableCall({
                method,
                status: 0,
                description: "Network error",
                retryAfterSeconds: undefined,
              }),
          ),
        );

        const bodyText = yield* response.text.pipe(
          Effect.mapError(
            () =>
              new TelegramError({
                method,
                status: response.status,
                description: "Failed to read response body",
              }),
          ),
        );

        const json = yield* decodeJsonText(bodyText).pipe(
          Effect.match({
            onFailure: () => undefined,
            onSuccess: (value) => value,
          }),
        );
        const failure =
          json === undefined
            ? undefined
            : yield* decodeFailureBody(json).pipe(
                Effect.match({
                  onFailure: () => undefined,
                  onSuccess: (value) => value,
                }),
              );

        if (response.status >= 200 && response.status < 300 && failure === undefined) {
          if (json === undefined) {
            return yield* Effect.fail(invalidResponse(method, response.status));
          }
          const parsed = yield* decodeResultBody(json).pipe(
            Effect.mapError(() => invalidResponse(method, response.status)),
          );
          return yield* decodeResult(parsed.result).pipe(
            Effect.mapError(() => invalidResponse(method, response.status)),
          );
        }

        return yield* Effect.fail(failureOf(method, response.status, bodyText, failure));
      });

      return runOnce.pipe(Effect.retry(retrySchedule), Effect.mapError(toPublicError));
    };

    const callMultipartMethod = <A>(
      method: string,
      entries: Record<string, string | globalThis.Blob>,
      decodeResult: (result: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ): Effect.Effect<A, TelegramError> => {
      const runOnce = Effect.gen(function* () {
        const request = HttpClientRequest.bodyFormDataRecord(
          HttpClientRequest.post(methodUrl(apiBase, token, method)),
          entries,
        );

        const response = yield* http.execute(request).pipe(
          Effect.withTracerEnabled(false),
          Effect.mapError(
            () =>
              new RetryableCall({
                method,
                status: 0,
                description: "Network error",
                retryAfterSeconds: undefined,
              }),
          ),
        );

        const bodyText = yield* response.text.pipe(
          Effect.mapError(
            () =>
              new TelegramError({
                method,
                status: response.status,
                description: "Failed to read response body",
              }),
          ),
        );

        const json = yield* decodeJsonText(bodyText).pipe(
          Effect.match({
            onFailure: () => undefined,
            onSuccess: (value) => value,
          }),
        );
        const failure =
          json === undefined
            ? undefined
            : yield* decodeFailureBody(json).pipe(
                Effect.match({
                  onFailure: () => undefined,
                  onSuccess: (value) => value,
                }),
              );

        if (response.status >= 200 && response.status < 300 && failure === undefined) {
          if (json === undefined) {
            return yield* Effect.fail(invalidResponse(method, response.status));
          }
          const parsed = yield* decodeResultBody(json).pipe(
            Effect.mapError(() => invalidResponse(method, response.status)),
          );
          return yield* decodeResult(parsed.result).pipe(
            Effect.mapError(() => invalidResponse(method, response.status)),
          );
        }

        return yield* Effect.fail(failureOf(method, response.status, bodyText, failure));
      });

      return runOnce.pipe(Effect.retry(retrySchedule), Effect.mapError(toPublicError));
    };

    const replyMarkupField = (
      replyMarkup: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema> | undefined,
    ): Record<string, string> =>
      replyMarkup === undefined ? {} : { reply_markup: JSON.stringify(replyMarkup) };

    return {
      sendMessage: (input) =>
        callMethod(
          "sendMessage",
          {
            chat_id: chatId,
            text: input.text,
            ...(input.replyMarkup === undefined ? {} : { reply_markup: input.replyMarkup }),
          },
          Schema.decodeUnknownEffect(MessageSchema),
        ).pipe(Effect.map((message) => ({ messageId: message.message_id }))),

      sendPhoto: (input) => {
        const photo = new File([Buffer.from(input.jpeg)], "snapshot.jpg", { type: "image/jpeg" });
        return callMultipartMethod(
          "sendPhoto",
          {
            chat_id: String(chatId),
            photo,
            caption: input.caption,
            ...replyMarkupField(input.replyMarkup),
          },
          Schema.decodeUnknownEffect(MessageSchema),
        ).pipe(Effect.map((message) => ({ messageId: message.message_id })));
      },

      editMessageText: (input) =>
        callMethod(
          "editMessageText",
          {
            chat_id: chatId,
            message_id: input.messageId,
            text: input.text,
          },
          Schema.decodeUnknownEffect(MessageSchema),
        ).pipe(Effect.asVoid),

      editMessageCaption: (input) =>
        callMethod(
          "editMessageCaption",
          {
            chat_id: chatId,
            message_id: input.messageId,
            caption: input.caption,
          },
          Schema.decodeUnknownEffect(MessageSchema),
        ).pipe(Effect.asVoid),

      answerCallbackQuery: (input) =>
        callMethod(
          "answerCallbackQuery",
          {
            callback_query_id: input.callbackQueryId,
            ...(input.text === undefined ? {} : { text: input.text }),
          },
          Schema.decodeUnknownEffect(Schema.Boolean),
        ).pipe(Effect.asVoid),

      getUpdates: (input) =>
        callMethod(
          "getUpdates",
          {
            timeout: 30,
            ...(input.offset === undefined ? {} : { offset: input.offset }),
            allowed_updates: ["callback_query"],
          },
          Schema.decodeUnknownEffect(Schema.Array(UpdateSchema)),
        ).pipe(Effect.map((updates) => updates.map(toUpdate))),
    };
  });

export const makeTelegramClientLayer = (
  apiBase = TELEGRAM_API_BASE,
): Layer.Layer<TelegramClient, never, HttpClient.HttpClient | SettingsConfig> =>
  Layer.effect(TelegramClient, makeTelegramClient(apiBase));
