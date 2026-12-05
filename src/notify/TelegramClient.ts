import {
  Cause,
  Context,
  Data,
  Duration,
  Effect,
  type Exit,
  Layer,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { SettingsConfig, telegramAlertChats, telegramReviewChats } from "../config/Config.ts";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const maxAttempts = 5;
// Edits go to the wait message of the current visit, so a short list of recent messages is enough.
const maxTrackedMessages = 100;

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

const IncomingMessageSchema = Schema.Struct({
  chat: Schema.Struct({
    id: Schema.Number,
  }),
  from: Schema.optional(
    Schema.Struct({
      first_name: Schema.String,
    }),
  ),
});

const UpdateSchema = Schema.Struct({
  update_id: Schema.Number,
  callback_query: Schema.optional(CallbackQuerySchema),
  message: Schema.optional(IncomingMessageSchema),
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
type IncomingMessageBody = Schema.Schema.Type<typeof IncomingMessageSchema>;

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

export type TelegramAudience = "alert" | "review";

// The chats of a message. When unset, the alert chats.
type AudienceField = { readonly audience?: TelegramAudience };

export type SendMessageInput = {
  readonly text: string;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
} & AudienceField;

export type SendReplyInput = {
  readonly messageId: number;
  readonly text: string;
} & AudienceField;

export type SendPhotoInput = {
  readonly caption: string;
  readonly jpeg: Uint8Array;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
} & AudienceField;

export type EditMessageTextInput = {
  readonly messageId: number;
  readonly text: string;
} & AudienceField;

export type EditMessageCaptionInput = {
  readonly messageId: number;
  readonly caption: string;
} & AudienceField;

export type EditMessageReplyMarkupInput = {
  readonly messageId: number;
  readonly replyMarkup?: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema>;
} & AudienceField;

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

export type IncomingMessage = {
  readonly chatId: number;
  readonly firstName?: string;
};

export type TelegramUpdate = {
  readonly updateId: number;
  readonly callbackQuery?: CallbackQuery;
  readonly message?: IncomingMessage;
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

const messageFrom = (message: IncomingMessageBody): IncomingMessage => {
  const firstName = message.from?.first_name;
  return { chatId: message.chat.id, ...(firstName === undefined ? {} : { firstName }) };
};

const toUpdate = (update: Schema.Schema.Type<typeof UpdateSchema>): TelegramUpdate => {
  if (update.callback_query !== undefined) {
    return { updateId: update.update_id, callbackQuery: callbackQueryFrom(update.callback_query) };
  }
  if (update.message !== undefined) {
    return { updateId: update.update_id, message: messageFrom(update.message) };
  }
  return { updateId: update.update_id };
};

export interface TelegramClientService {
  readonly sendMessage: (
    input: SendMessageInput,
  ) => Effect.Effect<{ readonly messageId: number }, TelegramError>;
  readonly sendPhoto: (
    input: SendPhotoInput,
  ) => Effect.Effect<{ readonly messageId: number }, TelegramError>;
  readonly sendReply: (input: SendReplyInput) => Effect.Effect<void, TelegramError>;
  readonly editMessageText: (input: EditMessageTextInput) => Effect.Effect<void, TelegramError>;
  readonly editMessageCaption: (
    input: EditMessageCaptionInput,
  ) => Effect.Effect<void, TelegramError>;
  readonly editMessageReplyMarkup: (
    input: EditMessageReplyMarkupInput,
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

type ChatMessage = { readonly chatId: number; readonly messageId: number };

// Message ids are unique only in one chat. The alert and review main chats can differ.
const copiesKey = (message: ChatMessage): string => `${message.chatId}:${message.messageId}`;

const logChatFailure = (error: TelegramError) =>
  Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`);

const makeTelegramClient = (
  apiBase: string,
): Effect.Effect<TelegramClientService, never, HttpClient.HttpClient | SettingsConfig> =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const http = yield* HttpClient.HttpClient;
    const token = Redacted.value(settings.telegramBotToken);
    const chatIdsFor = ({ audience }: AudienceField) =>
      audience === "review" ? telegramReviewChats(settings) : telegramAlertChats(settings);
    // Main chat message key -> the same message in each chat, main chat first. Only recent messages.
    const copiesByMainId = yield* Ref.make(
      new Map<string, readonly [ChatMessage, ...Array<ChatMessage>]>(),
    );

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

    const callRequest = <A>(
      method: string,
      makeRequest: Effect.Effect<HttpClientRequest.HttpClientRequest, TelegramError>,
      decodeResult: (result: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ): Effect.Effect<A, TelegramError> => {
      const runOnce = Effect.gen(function* () {
        const request = yield* makeRequest;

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

    const callMethod = <A>(
      method: string,
      body: unknown,
      decodeResult: (result: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ): Effect.Effect<A, TelegramError> =>
      callRequest(
        method,
        HttpClientRequest.bodyJson(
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
        ),
        decodeResult,
      );

    const replyMarkupField = (
      replyMarkup: Schema.Schema.Type<typeof InlineKeyboardMarkupSchema> | undefined,
    ): Record<string, string> =>
      replyMarkup === undefined ? {} : { reply_markup: JSON.stringify(replyMarkup) };

    // Do the call in each chat, main chat first.
    // The caller gets the main chat result and logs its failure.
    // A failure in another chat is logged here. It does not stop the other chats.
    const inEveryChat = <T, A>(
      targets: readonly [T, ...Array<T>],
      call: (target: T) => Effect.Effect<A, TelegramError>,
    ): Effect.Effect<{ readonly main: Exit.Exit<A, TelegramError>; readonly others: Array<A> }> =>
      Effect.gen(function* () {
        const [mainTarget, ...otherTargets] = targets;
        const main = yield* Effect.exit(call(mainTarget));
        const others = yield* Effect.forEach(otherTargets, (target) =>
          call(target).pipe(Effect.tapError(logChatFailure), Effect.option),
        );
        return {
          main,
          others: others.flatMap((other) => (Option.isSome(other) ? [other.value] : [])),
        };
      });

    const sendToAllChats = (
      input: AudienceField,
      send: (chatId: number) => Effect.Effect<{ readonly message_id: number }, TelegramError>,
    ): Effect.Effect<{ readonly messageId: number }, TelegramError> =>
      Effect.gen(function* () {
        const { main, others } = yield* inEveryChat(chatIdsFor(input), (chatId) =>
          send(chatId).pipe(
            Effect.map((message): ChatMessage => ({ chatId, messageId: message.message_id })),
          ),
        );
        const sent = yield* main;
        if (others.length > 0) {
          yield* Ref.update(copiesByMainId, (map) => {
            const next = new Map(map).set(copiesKey(sent), [sent, ...others]);
            for (const oldKey of [...next.keys()].slice(0, -maxTrackedMessages)) {
              next.delete(oldKey);
            }
            return next;
          });
        }
        return { messageId: sent.messageId };
      });

    const editInAllChats = (
      input: AudienceField & { readonly messageId: number },
      edit: (target: ChatMessage) => Effect.Effect<unknown, TelegramError>,
    ): Effect.Effect<void, TelegramError> =>
      Effect.gen(function* () {
        const mainMessage = { chatId: chatIdsFor(input)[0], messageId: input.messageId };
        const copies = (yield* Ref.get(copiesByMainId)).get(copiesKey(mainMessage)) ?? [
          mainMessage,
        ];
        const { main } = yield* inEveryChat(copies, edit);
        yield* main;
      });

    return {
      sendMessage: (input) =>
        sendToAllChats(input, (chatId) =>
          callMethod(
            "sendMessage",
            {
              chat_id: chatId,
              text: input.text,
              ...(input.replyMarkup === undefined ? {} : { reply_markup: input.replyMarkup }),
            },
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

      sendPhoto: (input) =>
        sendToAllChats(input, (chatId) =>
          callRequest(
            "sendPhoto",
            Effect.sync(() =>
              HttpClientRequest.bodyFormDataRecord(
                HttpClientRequest.post(methodUrl(apiBase, token, "sendPhoto")),
                {
                  chat_id: String(chatId),
                  photo: new File([Buffer.from(input.jpeg)], "snapshot.jpg", {
                    type: "image/jpeg",
                  }),
                  caption: input.caption,
                  ...replyMarkupField(input.replyMarkup),
                },
              ),
            ),
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

      sendReply: (input) =>
        editInAllChats(input, (target) =>
          callMethod(
            "sendMessage",
            {
              chat_id: target.chatId,
              text: input.text,
              reply_to_message_id: target.messageId,
            },
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

      editMessageText: (input) =>
        editInAllChats(input, (target) =>
          callMethod(
            "editMessageText",
            { chat_id: target.chatId, message_id: target.messageId, text: input.text },
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

      editMessageCaption: (input) =>
        editInAllChats(input, (target) =>
          callMethod(
            "editMessageCaption",
            { chat_id: target.chatId, message_id: target.messageId, caption: input.caption },
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

      editMessageReplyMarkup: (input) =>
        editInAllChats(input, (target) =>
          callMethod(
            "editMessageReplyMarkup",
            {
              chat_id: target.chatId,
              message_id: target.messageId,
              ...(input.replyMarkup === undefined ? {} : { reply_markup: input.replyMarkup }),
            },
            Schema.decodeUnknownEffect(MessageSchema),
          ),
        ),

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
            allowed_updates: ["callback_query", "message"],
          },
          Schema.decodeUnknownEffect(Schema.Array(UpdateSchema)),
        ).pipe(Effect.map((updates) => updates.map(toUpdate))),
    };
  });

export const makeTelegramClientLayer = (
  apiBase = TELEGRAM_API_BASE,
): Layer.Layer<TelegramClient, never, HttpClient.HttpClient | SettingsConfig> =>
  Layer.effect(TelegramClient, makeTelegramClient(apiBase));
