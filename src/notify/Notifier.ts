import { Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.js";
import {
  ackCallbackData,
  editMessageText,
  reminderMessageText,
  waitMessageText,
} from "./messages.js";
import { TelegramClient, type TelegramError } from "./TelegramClient.js";
import type { NotifierEditKind, Visit } from "./Visit.js";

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

export const NotifierLive: Layer.Layer<Notifier, never, TelegramClient | SettingsConfig> =
  Layer.effect(
    Notifier,
    Effect.gen(function* () {
      const client = yield* TelegramClient;
      const settings = yield* SettingsConfig;
      const timeZone = settings.tz ?? "Europe/Warsaw";
      const maxReminders = settings.maxReminders ?? 5;
      const messageIds = yield* Ref.make(new Map<string, number>());

      const editStored = (visitId: string, text: string): Effect.Effect<void, TelegramError> =>
        Effect.gen(function* () {
          const map = yield* Ref.get(messageIds);
          const messageId = map.get(visitId);
          if (messageId === undefined) {
            return;
          }
          yield* client.editMessageText({ messageId, text });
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
            const { messageId } = yield* client.sendMessage({ text, replyMarkup });
            yield* Ref.update(messageIds, (map) => {
              const next = new Map(map);
              next.set(visit.visitId, messageId);
              return next;
            });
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
