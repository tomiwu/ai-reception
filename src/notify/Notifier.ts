import { Context, Effect, Exit, Layer, Option, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { FrameSource } from "../frames/FrameSource.ts";
import { LatestFrame } from "../frames/LatestFrame.ts";
import {
  ackCallbackData,
  editMessageText,
  reminderMessageText,
  waitMessageText,
} from "./messages.ts";
import { alertFalseData } from "./reviewCallbackData.ts";
import { TelegramClient, type TelegramError } from "./TelegramClient.ts";
import type { NotifierEditKind, Visit } from "./Visit.ts";

type StoredMessage = {
  readonly messageId: number;
  readonly hasPhoto: boolean;
};

export interface NotifierService {
  readonly sendWait: (visit: Visit) => Effect.Effect<void, TelegramError>;
  readonly sendReminder: (
    visit: Visit,
    reminderIndex: number,
    waitedSeconds: number,
  ) => Effect.Effect<void, TelegramError>;
  readonly edit: (visit: Visit, kind: NotifierEditKind) => Effect.Effect<void, TelegramError>;
}

export class Notifier extends Context.Service<Notifier, NotifierService>()("Notifier") {}

const waitMarkup = (visitId: string) => ({
  inline_keyboard: [
    [
      { text: "I am coming", callback_data: ackCallbackData(visitId) },
      { text: "False alarm", callback_data: alertFalseData(visitId) },
    ],
  ],
});

export const NotifierLive: Layer.Layer<
  Notifier,
  never,
  TelegramClient | SettingsConfig | FrameSource | LatestFrame
> = Layer.effect(
  Notifier,
  Effect.gen(function* () {
    const client = yield* TelegramClient;
    const settings = yield* SettingsConfig;
    const latestFrame = yield* LatestFrame;
    const frames = yield* FrameSource;
    const timeZone = settings.tz ?? "Europe/Warsaw";
    const maxReminders = settings.maxReminders ?? 5;
    const snapshotOn = settings.telegramSnapshot === "on";
    const messageIds = yield* Ref.make(new Map<string, StoredMessage>());

    const editStored = (visitId: string, text: string): Effect.Effect<void, TelegramError> =>
      Effect.gen(function* () {
        const stored = (yield* Ref.get(messageIds)).get(visitId);
        if (stored === undefined) {
          return;
        }
        if (stored.hasPhoto) {
          yield* client.editMessageCaption({ messageId: stored.messageId, caption: text });
          return;
        }
        yield* client.editMessageText({ messageId: stored.messageId, text });
      });

    const clearMarkup = (visitId: string): Effect.Effect<void, TelegramError> =>
      Effect.gen(function* () {
        const stored = (yield* Ref.get(messageIds)).get(visitId);
        if (stored === undefined) {
          return;
        }
        yield* client.editMessageReplyMarkup({ messageId: stored.messageId });
      });

    const storeMessage = (visitId: string, messageId: number, hasPhoto: boolean) =>
      Ref.update(messageIds, (map) => {
        const next = new Map(map);
        next.set(visitId, { messageId, hasPhoto });
        return next;
      });

    const sendWaitText = (visit: Visit, text: string) =>
      Effect.gen(function* () {
        const { messageId } = yield* client.sendMessage({
          text,
          replyMarkup: waitMarkup(visit.visitId),
        });
        yield* storeMessage(visit.visitId, messageId, false);
      });

    return {
      sendWait: (visit) =>
        Effect.gen(function* () {
          const text = waitMessageText(visit.startedAtMillis, timeZone);
          if (!snapshotOn) {
            yield* sendWaitText(visit, text);
            return;
          }

          const stored = yield* Ref.get(latestFrame);
          const frame = yield* (
            Option.isSome(stored) ? Effect.succeed(stored.value) : frames.capture()
          ).pipe(Effect.option);
          if (Option.isNone(frame)) {
            yield* sendWaitText(visit, text);
            return;
          }

          const sent = yield* client
            .sendPhoto({
              caption: text,
              jpeg: frame.value.jpeg,
              replyMarkup: waitMarkup(visit.visitId),
            })
            .pipe(Effect.exit);
          if (Exit.isFailure(sent)) {
            yield* sendWaitText(visit, text);
            return;
          }
          yield* storeMessage(visit.visitId, sent.value.messageId, true);
        }),

      sendReminder: (visit, reminderIndex, waitedSeconds) =>
        client
          .sendMessage({
            text: reminderMessageText(reminderIndex, maxReminders, waitedSeconds),
            replyMarkup: waitMarkup(visit.visitId),
          })
          .pipe(Effect.asVoid),

      edit: (visit, kind) =>
        Effect.gen(function* () {
          yield* editStored(visit.visitId, editMessageText(kind, timeZone));
          if (kind._tag === "FalseAlarm") {
            yield* clearMarkup(visit.visitId);
          }
        }),
    };
  }),
);
