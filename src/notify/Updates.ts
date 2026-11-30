import { Context, Duration, Effect, Layer, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { parseAckVisitId } from "./callbackData.ts";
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
  if (query === undefined || query.chatId === undefined || !chatIds.has(query.chatId)) {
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

const logUnknownChat = (chatId: number, fromFirstName: string) =>
  Effect.logInfo(`telegram_unknown_chat chat_id=${String(chatId)} first_name=${fromFirstName}`);

const handleUpdate = (
  update: TelegramUpdate,
  chatIds: ReadonlySet<number>,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
): Effect.Effect<ButtonTap | undefined> =>
  Effect.gen(function* () {
    const unknown = update.unknownChatMessage;
    if (unknown !== undefined) {
      if (!chatIds.has(unknown.chatId)) {
        yield* logUnknownChat(unknown.chatId, unknown.fromFirstName);
      }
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
        const tap = yield* handleUpdate(update, chatIds, activeVisit, client);
        if (tap !== undefined) {
          yield* Queue.offer(out, tap);
        }
      }
    }),
  );

export const UpdatesLive: Layer.Layer<
  Updates,
  never,
  TelegramClient | SettingsConfig | ActiveVisit
> = Layer.effect(
  Updates,
  Effect.gen(function* () {
    const client = yield* TelegramClient;
    const settings = yield* SettingsConfig;
    const activeVisit = yield* ActiveVisit;
    const offsetRef = yield* Ref.make<number | undefined>(undefined);
    const out = yield* Queue.unbounded<ButtonTap>();
    const chatIds = new Set(settings.telegramChatIds);
    const run = pollLoop(offsetRef, out, chatIds, activeVisit, client);

    return {
      taps: Stream.fromQueue(out),
      run,
    };
  }),
);
