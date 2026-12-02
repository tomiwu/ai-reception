import { Context, Duration, Effect, Layer, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { parseAckVisitId } from "./callbackData.ts";
import { isReviewCallback } from "./reviewCallbackData.ts";
import { Review, type ReviewService } from "./Review.ts";
import {
  TelegramClient,
  type TelegramClientService,
  type TelegramError,
  type TelegramUpdate,
} from "./TelegramClient.ts";

const endedVisitText = "This visit has ended." as const;
const pollRetryDelay = Duration.seconds(1);
const noUpdates: ReadonlyArray<TelegramUpdate> = [];

export type ButtonTap = {
  readonly visitId: string;
  readonly from: string;
};

export class ActiveVisit extends Context.Service<ActiveVisit, Ref.Ref<Option.Option<string>>>()(
  "ActiveVisit",
) {}

export interface UpdatesService {
  readonly taps: Stream.Stream<ButtonTap, never>;
  readonly run: Effect.Effect<never, never, never>;
}

export class Updates extends Context.Service<Updates, UpdatesService>()("Updates") {}

const logTelegramFailure = (error: TelegramError) =>
  Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`);

type ParsedTap = {
  readonly callbackQueryId: string;
  readonly visitId: string;
  readonly from: string;
};

const parsedTap = (update: TelegramUpdate, chatIds: ReadonlySet<number>): ParsedTap | undefined => {
  const query = update.callbackQuery;
  if (query?.chatId === undefined || !chatIds.has(query.chatId)) {
    return undefined;
  }
  const visitId = parseAckVisitId(query.data);
  const from = query.fromName;
  if (visitId === undefined || from === undefined) {
    return undefined;
  }
  return {
    callbackQueryId: query.id,
    visitId,
    from,
  };
};

const answerTap = (client: TelegramClientService, callbackQueryId: string, text?: string) =>
  client
    .answerCallbackQuery({
      callbackQueryId,
      ...(text === undefined ? {} : { text }),
    })
    .pipe(Effect.catchTag("TelegramError", logTelegramFailure));

// Taps from other chats are ignored (R9).
const handleUpdate = (
  update: TelegramUpdate,
  chatIds: ReadonlySet<number>,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
  review: ReviewService,
): Effect.Effect<ButtonTap | undefined> =>
  Effect.gen(function* () {
    const message = update.message;
    if (message !== undefined) {
      if (!chatIds.has(message.chatId)) {
        yield* Effect.logInfo({
          event: "telegram_unknown_chat",
          chatId: message.chatId,
          firstName: message.firstName,
        });
      }
      return undefined;
    }
    const query = update.callbackQuery;
    if (query === undefined || query.chatId === undefined || !chatIds.has(query.chatId)) {
      return undefined;
    }
    if (isReviewCallback(query.data)) {
      yield* answerTap(client, query.id);
      yield* review.handleCallback(query);
      return undefined;
    }
    const tap = parsedTap(update, chatIds);
    if (tap === undefined) {
      return undefined;
    }
    const active = yield* Ref.get(activeVisit);
    if (Option.isNone(active) || active.value !== tap.visitId) {
      yield* answerTap(client, tap.callbackQueryId, endedVisitText);
      return undefined;
    }
    yield* answerTap(client, tap.callbackQueryId);
    return { visitId: tap.visitId, from: tap.from };
  });

const pollLoop = (
  offsetRef: Ref.Ref<number | undefined>,
  out: Queue.Enqueue<ButtonTap>,
  chatIds: ReadonlySet<number>,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
  review: ReviewService,
): Effect.Effect<never, never, never> =>
  Effect.forever(
    Effect.gen(function* () {
      const offset = yield* Ref.get(offsetRef);
      const updates = yield* client
        .getUpdates(offset === undefined ? {} : { offset })
        .pipe(
          Effect.catchTag("TelegramError", (error) =>
            logTelegramFailure(error).pipe(
              Effect.andThen(Effect.sleep(pollRetryDelay)),
              Effect.as(noUpdates),
            ),
          ),
        );
      for (const update of updates) {
        yield* Ref.set(offsetRef, update.updateId + 1);
        const tap = yield* handleUpdate(update, chatIds, activeVisit, client, review);
        if (tap !== undefined) {
          yield* Queue.offer(out, tap);
        }
      }
    }),
  );

export const UpdatesLive: Layer.Layer<
  Updates,
  never,
  TelegramClient | SettingsConfig | ActiveVisit | Review
> = Layer.effect(
  Updates,
  Effect.gen(function* () {
    const client = yield* TelegramClient;
    const settings = yield* SettingsConfig;
    const activeVisit = yield* ActiveVisit;
    const review = yield* Review;
    const offsetRef = yield* Ref.make<number | undefined>(undefined);
    const out = yield* Queue.unbounded<ButtonTap>();
    const chatIds = new Set(settings.telegramChatIds);
    const run = pollLoop(offsetRef, out, chatIds, activeVisit, client, review);

    return {
      taps: Stream.fromQueue(out),
      run,
    };
  }),
);
