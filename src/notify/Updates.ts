import { Context, Duration, Effect, Layer, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig, telegramAlertChats, telegramReviewChats } from "../config/Config.ts";
import { parseAckVisitId } from "./callbackData.ts";
import { Review, type ReviewService } from "./Review.ts";
import {
  isAlertFeedbackCallback,
  isFrameReviewCallback,
  isReviewCallback,
  parseAlertCallback,
} from "./reviewCallbackData.ts";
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
  readonly action: "coming" | "false_alert";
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

// The chat ids that may send each kind of tap. A chat can be in both lists.
type Chats = {
  readonly alert: ReadonlySet<number>;
  readonly review: ReadonlySet<number>;
  readonly any: ReadonlySet<number>;
};

const logUnknownChat = (chatId: number, firstName: string | undefined) =>
  Effect.logInfo({ event: "telegram_unknown_chat", chatId, firstName });

// Review taps come from review chats. Alert feedback and ack taps come from alert chats.
const allowedChats = (data: string | undefined, chats: Chats): ReadonlySet<number> => {
  if (isFrameReviewCallback(data)) {
    return chats.review;
  }
  if (isAlertFeedbackCallback(data) || parseAckVisitId(data) !== undefined) {
    return chats.alert;
  }
  return chats.any;
};

const answerTap = (client: TelegramClientService, callbackQueryId: string, text?: string) =>
  client
    .answerCallbackQuery({
      callbackQueryId,
      ...(text === undefined ? {} : { text }),
    })
    .pipe(Effect.catchTag("TelegramError", logTelegramFailure));

const handleUpdate = (
  update: TelegramUpdate,
  chats: Chats,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
  review: ReviewService,
): Effect.Effect<ButtonTap | undefined> =>
  Effect.gen(function* () {
    const message = update.message;
    if (message !== undefined) {
      if (!chats.any.has(message.chatId)) {
        yield* logUnknownChat(message.chatId, message.firstName);
      }
      return undefined;
    }
    const query = update.callbackQuery;
    if (query?.chatId === undefined) {
      return undefined;
    }
    if (!allowedChats(query.data, chats).has(query.chatId)) {
      yield* logUnknownChat(query.chatId, query.fromName);
      return undefined;
    }
    const alertFeedback = parseAlertCallback(query.data);
    if (alertFeedback?._tag === "False") {
      const from = query.fromName;
      if (from === undefined) {
        return undefined;
      }
      const active = yield* Ref.get(activeVisit);
      if (Option.isNone(active) || active.value !== alertFeedback.visitId) {
        yield* answerTap(client, query.id, endedVisitText);
        return undefined;
      }
      yield* answerTap(client, query.id);
      return { visitId: alertFeedback.visitId, from, action: "false_alert" };
    }
    if (isReviewCallback(query.data)) {
      yield* answerTap(client, query.id);
      yield* review.handleCallback(query);
      return undefined;
    }
    const visitId = parseAckVisitId(query.data);
    const from = query.fromName;
    if (visitId === undefined || from === undefined) {
      return undefined;
    }
    const active = yield* Ref.get(activeVisit);
    if (Option.isNone(active) || active.value !== visitId) {
      yield* answerTap(client, query.id, endedVisitText);
      return undefined;
    }
    yield* answerTap(client, query.id);
    return { visitId, from, action: "coming" };
  });

const pollLoop = (
  offsetRef: Ref.Ref<number | undefined>,
  out: Queue.Enqueue<ButtonTap>,
  chats: Chats,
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
        const tap = yield* handleUpdate(update, chats, activeVisit, client, review);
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
    const reviewService = yield* Review;
    const offsetRef = yield* Ref.make<number | undefined>(undefined);
    const out = yield* Queue.unbounded<ButtonTap>();
    const alert = telegramAlertChats(settings);
    const review = telegramReviewChats(settings);
    const chats: Chats = {
      alert: new Set(alert),
      review: new Set(review),
      any: new Set([...alert, ...review]),
    };
    const run = pollLoop(offsetRef, out, chats, activeVisit, client, reviewService);

    return {
      taps: Stream.fromQueue(out),
      run,
    };
  }),
);
