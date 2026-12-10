import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, Option, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { AlertFrames, AlertFramesLive, qualifiesAlertPhoto } from "../../src/app/AlertFrames.ts";
import { AlertPhotoConfirmPassLive } from "../../src/app/AlertPhotoConfirm.ts";
import { runReception } from "../../src/app/reception.ts";
import { VisitStateStoreMemory } from "../../src/app/VisitStateStore.ts";
import { visitGateTestLayer } from "../helpers/visitTestLayers.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { GatedZoneLabel } from "../../src/label/GatedLabeler.ts";
import { Notifier, type NotifierService } from "../../src/notify/Notifier.ts";
import { type RecordedNotifierCall } from "../../src/notify/NotifierTest.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.ts";
import { TelegramClient, type TelegramClientService } from "../../src/notify/TelegramClient.ts";

const zoneLabel = (zone: "guest" | "staff", persons: number, reused: boolean): GatedZoneLabel => ({
  zone,
  persons,
  confidence: 0.9,
  model: "test",
  at: 0,
  reused,
});

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

describe("qualifiesAlertPhoto", () => {
  it("needs a fresh confident guest label and an empty staff zone", () => {
    const guest = zoneLabel("guest", 1, false);
    expect(qualifiesAlertPhoto([guest, zoneLabel("staff", 0, false)], 0.5, false)).toBe(true);
    expect(qualifiesAlertPhoto([guest], 0.5, false)).toBe(true);
    expect(qualifiesAlertPhoto([zoneLabel("guest", 1, true)], 0.5, false)).toBe(false);
    expect(qualifiesAlertPhoto([zoneLabel("guest", 0, false)], 0.5, false)).toBe(false);
    expect(qualifiesAlertPhoto([guest], 0.95, false)).toBe(false);
    expect(qualifiesAlertPhoto([guest, zoneLabel("staff", 0, false)], 0.5, true)).toBe(false);
  });
});

describe("runReception alert photo", () => {
  const visitSettings = {
    waitMs: 10_000,
    visitGoneMs: 15_000,
    reopenCooldownMs: 120_000,
    reminderMs: 60_000,
    maxReminders: 5,
  };

  const chatSettings = { tz: "UTC", telegramChatIds: [1] } as unknown as Settings;

  const telegram: TelegramClientService = {
    sendMessage: () => Effect.succeed({ messageId: 1 }),
    sendPhoto: () => Effect.succeed({ messageId: 1 }),
    sendReply: () => Effect.void,
    editMessageText: () => Effect.void,
    editMessageCaption: () => Effect.void,
    editMessageReplyMarkup: () => Effect.void,
    answerCallbackQuery: () => Effect.void,
    getUpdates: () => Effect.never,
  };

  const layers = (activeVisit: Ref.Ref<Option.Option<string>>, notifier: NotifierService) =>
    Layer.mergeAll(
      AlertFramesLive,
      AlertPhotoConfirmPassLive,
      VisitStateStoreMemory,
      visitGateTestLayer,
      Layer.succeed(Notifier, notifier),
      Layer.succeed(ActiveVisit, activeVisit),
      Layer.succeed(SettingsConfig, chatSettings),
      Layer.succeed(TelegramClient, telegram),
      ReviewNoop,
      UpdatesLive.pipe(
        Layer.provide(Layer.succeed(TelegramClient, telegram)),
        Layer.provide(Layer.succeed(SettingsConfig, chatSettings)),
        Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
        Layer.provide(ReviewNoop),
      ),
    );

  // The guest zone is occupied at 20 s. The alert is due at 30 s.
  const skippedVisit = (candidateAt: number | undefined) =>
    Effect.gen(function* () {
      const activeVisit = yield* Ref.make(Option.none<string>());
      const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
      let skips = 0;
      const countSkips = Logger.make(({ message }) => {
        if (JSON.stringify(message).includes("alert_skipped_no_photo_frame")) {
          skips += 1;
        }
      });
      const notifier: NotifierService = {
        restoreVisitMessage: () => Effect.void,
        sendWait: (visit) =>
          Ref.update(calls, (items) => [...items, { _tag: "sendWait", visit } as const]).pipe(
            Effect.as({ messageId: 1001, hasPhoto: false }),
          ),
        sendReminder: () => Effect.void,
        sendEventReply: () => Effect.void,
        edit: () => Effect.void,
      };
      const occupancy = Stream.fromIterable([{ guest: true, staff: false, at: 20_000 }]);
      const fiber = yield* Effect.gen(function* () {
        const frames = yield* AlertFrames;
        if (candidateAt !== undefined) {
          yield* frames.noteAlertPhotoCandidate({ jpeg: tinyJpeg, at: candidateAt });
        }
        return yield* runReception({
          settings: visitSettings,
          occupancy,
          camera: Stream.never,
        }).pipe(Effect.forkDetach);
      }).pipe(
        Effect.provide(layers(activeVisit, notifier)),
        Effect.provide(Logger.layer([countSkips])),
      );

      yield* TestClock.adjust(30_000);
      for (let turn = 0; turn < 50; turn += 1) {
        yield* Effect.yieldNow;
      }
      yield* Fiber.interrupt(fiber);
      return { calls: yield* Ref.get(calls), skips };
    });

  it.effect("skips the alert once when AlertFrames has no qualifying photo", () =>
    Effect.gen(function* () {
      expect(yield* skippedVisit(undefined)).toEqual({ calls: [], skips: 1 });
    }),
  );

  it.effect("skips the alert when the only photo is older than the wait start", () =>
    Effect.gen(function* () {
      expect(yield* skippedVisit(5_000)).toEqual({ calls: [], skips: 1 });
    }),
  );

  it.effect("sends the stored alert photo on the first alert", () =>
    Effect.gen(function* () {
      const activeVisit = yield* Ref.make(Option.none<string>());
      const waitPhotos: Array<Uint8Array | undefined> = [];
      const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
      const notifierWithCalls: NotifierService = {
        restoreVisitMessage: () => Effect.void,
        sendWait: (visit, photo) =>
          Effect.gen(function* () {
            waitPhotos.push(photo?.jpeg);
            yield* Ref.update(calls, (items) => [...items, { _tag: "sendWait", visit } as const]);
            return { messageId: 1001, hasPhoto: photo !== undefined };
          }),
        sendReminder: () => Effect.void,
        sendEventReply: () => Effect.void,
        edit: () => Effect.void,
      };

      const occupancy = Stream.fromIterable([{ guest: true, staff: false, at: 0 }]);
      const fiber = yield* Effect.gen(function* () {
        const frames = yield* AlertFrames;
        yield* frames.noteAlertPhotoCandidate({ jpeg: tinyJpeg, at: 5_000 });
        return yield* runReception({
          settings: visitSettings,
          occupancy,
          camera: Stream.never,
        }).pipe(Effect.forkDetach);
      }).pipe(Effect.provide(layers(activeVisit, notifierWithCalls)));

      yield* Effect.yieldNow;
      yield* TestClock.adjust(10_000);
      yield* Effect.yieldNow;
      expect((yield* Ref.get(calls)).length).toBe(1);
      expect(waitPhotos[0]).toBe(tinyJpeg);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
