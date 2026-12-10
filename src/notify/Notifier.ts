import { Context, Effect, Exit, Layer, Option, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { type Frame, FrameSource } from "../frames/FrameSource.ts";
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

export type StoredMessage = {
  readonly messageId: number;
  readonly hasPhoto: boolean;
};

export interface NotifierService {
  readonly restoreVisitMessage: (
    visitId: string,
    messageId: number,
    hasPhoto: boolean,
  ) => Effect.Effect<void>;
  readonly sendWait: (
    visit: Visit,
    photo: Frame | undefined,
  ) => Effect.Effect<StoredMessage | undefined, TelegramError>;
  readonly sendReminder: (
    visit: Visit,
    reminderIndex: number,
    waitedSeconds: number,
  ) => Effect.Effect<void, TelegramError>;
  readonly sendEventReply: (visit: Visit, text: string) => Effect.Effect<void, TelegramError>;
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
        const stored = { messageId, hasPhoto: false };
        yield* storeMessage(visit.visitId, messageId, false);
        return stored;
      });

    return {
      restoreVisitMessage: (visitId, messageId, hasPhoto) =>
        storeMessage(visitId, messageId, hasPhoto),
      sendWait: (visit, photo) =>
        Effect.gen(function* () {
          const text = waitMessageText(visit.startedAtMillis, timeZone);
          if (!snapshotOn) {
            return yield* sendWaitText(visit, text);
          }

          // Without a given photo, use the last frame, or capture one.
          const stored = photo === undefined ? yield* Ref.get(latestFrame) : Option.some(photo);
          const frame = yield* (
            Option.isSome(stored) ? Effect.succeed(stored.value) : frames.capture()
          ).pipe(Effect.option);
          if (Option.isNone(frame)) {
            return yield* sendWaitText(visit, text);
          }

          const sent = yield* client
            .sendPhoto({
              caption: text,
              jpeg: frame.value.jpeg,
              replyMarkup: waitMarkup(visit.visitId),
            })
            .pipe(Effect.exit);
          if (Exit.isFailure(sent)) {
            return yield* sendWaitText(visit, text);
          }
          const message = { messageId: sent.value.messageId, hasPhoto: true };
          yield* storeMessage(visit.visitId, message.messageId, true);
          return message;
        }),

      sendReminder: (visit, reminderIndex, waitedSeconds) =>
        client
          .sendMessage({
            text: reminderMessageText(reminderIndex, maxReminders, waitedSeconds),
            replyMarkup: waitMarkup(visit.visitId),
          })
          .pipe(Effect.asVoid),

      sendEventReply: (visit, text) =>
        Effect.gen(function* () {
          const stored = (yield* Ref.get(messageIds)).get(visit.visitId);
          if (stored === undefined) {
            return;
          }
          yield* client.sendReply({ messageId: stored.messageId, text });
        }),

      edit: (visit, kind) => editStored(visit.visitId, editMessageText(kind, timeZone)),
    };
  }),
);
