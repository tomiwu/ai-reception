import { Context, Effect, Layer, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.js";
import { parseAckVisitId } from "./callbackData.js";
import {
  TelegramClient,
  type TelegramClientService,
  type TelegramError,
  type TelegramUpdate,
} from "./TelegramClient.js";

const endedVisitText = "This visit has ended." as const;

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

const tapFromUpdate = (
  update: TelegramUpdate,
  chatId: number,
):
  | { readonly callbackQueryId: string; readonly visitId: string; readonly from: string }
  | undefined => {
  const query = update.callbackQuery;
  if (query === undefined) {
    return undefined;
  }
  if (query.chatId !== chatId) {
    return undefined;
  }
  const visitId = parseAckVisitId(query.data);
  if (visitId === undefined) {
    return undefined;
  }
  const from = query.fromName;
  if (from === undefined) {
    return undefined;
  }
  return { callbackQueryId: query.id, visitId, from };
};

const handleUpdate = (
  update: TelegramUpdate,
  chatId: number,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
): Effect.Effect<ButtonTap | undefined, TelegramError> =>
  Effect.gen(function* () {
    const tap = tapFromUpdate(update, chatId);
    if (tap === undefined) {
      return undefined;
    }
    const active = yield* Ref.get(activeVisit);
    if (Option.isNone(active) || active.value !== tap.visitId) {
      yield* client.answerCallbackQuery({
        callbackQueryId: tap.callbackQueryId,
        text: endedVisitText,
      });
      return undefined;
    }
    yield* client.answerCallbackQuery({ callbackQueryId: tap.callbackQueryId });
    return { visitId: tap.visitId, from: tap.from };
  });

const pollLoop = (
  offsetRef: Ref.Ref<number | undefined>,
  out: Queue.Enqueue<ButtonTap>,
  chatId: number,
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
): Effect.Effect<never, never, never> =>
  Effect.forever(
    Effect.gen(function* () {
      const offset = yield* Ref.get(offsetRef);
      const updates = yield* client
        .getUpdates(offset === undefined ? {} : { offset })
        .pipe(Effect.catchTag("TelegramError", () => Effect.succeed([] as const)));
      for (const update of updates) {
        yield* Ref.set(offsetRef, update.updateId + 1);
        const tap = yield* handleUpdate(update, chatId, activeVisit, client).pipe(
          Effect.catchTag("TelegramError", () => Effect.succeed(undefined)),
        );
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
    const run = pollLoop(offsetRef, out, settings.telegramChatId, activeVisit, client);

    return {
      taps: Stream.fromQueue(out),
      run,
    };
  }),
);
