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
import { TelegramClient, type TelegramError } from "./TelegramClient.ts";
import type { NotifierEditKind, Visit } from "./Visit.ts";

type StoredMessage = {
  readonly messageId: number;
  readonly hasPhoto: boolean;
};

export interface NotifierService {
  readonly sendWait: (
    visit: Visit,
  ) => Effect.Effect<void, TelegramError, FrameSource | LatestFrame>;
  readonly sendReminder: (
    visit: Visit,
    reminderIndex: number,
    waitedSeconds: number,
  ) => Effect.Effect<void, TelegramError>;
  readonly edit: (visit: Visit, kind: NotifierEditKind) => Effect.Effect<void, TelegramError>;
}

export class Notifier extends Context.Service<Notifier, NotifierService>()("Notifier") {}

export const NotifierLive: Layer.Layer<Notifier, never, TelegramClient | SettingsConfig> =
  Layer.effect(
    Notifier,
    Effect.gen(function* () {
      const client = yield* TelegramClient;
      const settings = yield* SettingsConfig;
      const timeZone = settings.tz ?? "Europe/Warsaw";
      const maxReminders = settings.maxReminders ?? 5;
      const snapshotOn = settings.telegramSnapshot === "on";
      const messageIds = yield* Ref.make(new Map<string, StoredMessage>());

      const editStored = (visitId: string, text: string): Effect.Effect<void, TelegramError> =>
        Effect.gen(function* () {
          const map = yield* Ref.get(messageIds);
          const stored = map.get(visitId);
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

      const sendWaitText = (
        visit: Visit,
        text: string,
        replyMarkup: {
          inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
        },
      ) =>
        Effect.gen(function* () {
          const { messageId } = yield* client.sendMessage({ text, replyMarkup });
          yield* storeMessage(visit.visitId, messageId, false);
        });

      return {
        sendWait: (visit) =>
          Effect.gen(function* () {
            const text = waitMessageText(visit.startedAtMillis, timeZone);
            const replyMarkup = {
              inline_keyboard: [
                [{ text: "I am coming", callback_data: ackCallbackData(visit.visitId) }],
              ],
            };
            if (!snapshotOn) {
              yield* sendWaitText(visit, text, replyMarkup);
              return;
            }

            const frame = yield* Effect.gen(function* () {
              const latestFrame = yield* LatestFrame;
              const stored = yield* Ref.get(latestFrame);
              if (Option.isSome(stored)) {
                return stored.value;
              }
              const source = yield* FrameSource;
              return yield* source.capture();
            }).pipe(Effect.option);
            if (Option.isNone(frame)) {
              yield* sendWaitText(visit, text, replyMarkup);
              return;
            }

            const sent = yield* client
              .sendPhoto({ caption: text, jpeg: frame.value.jpeg, replyMarkup })
              .pipe(Effect.exit);
            if (Exit.isFailure(sent)) {
              yield* sendWaitText(visit, text, replyMarkup);
              return;
            }
            yield* storeMessage(visit.visitId, sent.value.messageId, true);
          }),

        sendReminder: (visit, reminderIndex, waitedSeconds) =>
          Effect.gen(function* () {
            const text = reminderMessageText(reminderIndex, maxReminders, waitedSeconds);
            const replyMarkup = {
              inline_keyboard: [
                [{ text: "I am coming", callback_data: ackCallbackData(visit.visitId) }],
              ],
            };
            yield* client.sendMessage({ text, replyMarkup });
          }),

        edit: (visit, kind) => editStored(visit.visitId, editMessageText(kind, timeZone)),
      };
    }),
  );
