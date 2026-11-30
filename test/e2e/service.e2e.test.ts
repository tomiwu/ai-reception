import { assert, describe, it } from "@effect/vitest";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Redacted,
  type Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import sharp from "sharp";
import { makeServiceLayers } from "../../src/app/layers.js";
import { visitSettingsFrom } from "../../src/app/service.js";
import { runReception } from "../../src/app/reception.js";
import { type Settings, SettingsConfig } from "../../src/config/Config.js";
import { FrameSource } from "../../src/frames/FrameSource.js";
import {
  type RecordedNotifierCall,
  NotifierTestLive,
  NotifierTestRecorder,
} from "../../src/notify/NotifierTest.js";
import {
  TelegramClient,
  type TelegramClientService,
  type TelegramUpdate,
} from "../../src/notify/TelegramClient.js";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.js";
import { startFakeDahua } from "../frames/fakeDahuaServer.js";

const secretPassword = "example-password";

const makeTestJpeg = (fill: number): Promise<Uint8Array> =>
  sharp({
    create: { width: 120, height: 80, channels: 3, background: { r: fill, g: fill, b: fill } },
  })
    .jpeg()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer));

const callbackUpdate = (
  updateId: number,
  chatId: number,
  data: string,
  fromName = "Owner",
): TelegramUpdate => ({
  updateId,
  callbackQuery: {
    id: `cq-${updateId}`,
    data,
    chatId,
    messageId: 1,
    fromName,
  },
});

const blockingClient = (): TelegramClientService => ({
  sendMessage: () => Effect.succeed({ messageId: 1 }),
  editMessageText: () => Effect.void,
  answerCallbackQuery: () => Effect.void,
  getUpdates: () => Effect.never,
});

const visitSettings = visitSettingsFrom({
  waitSeconds: 1,
  emptySeconds: 1,
  reminderSeconds: 1,
  maxReminders: 5,
} as Settings);

const chatSettings = {
  telegramChatId: 111111111,
} as Settings;

const reminderSeconds = (calls: ReadonlyArray<RecordedNotifierCall>): Array<number> =>
  calls.flatMap((call) => (call._tag === "sendReminder" ? [call.waitedSeconds] : []));

const guestAt = (leaveAt: number) =>
  Stream.concat(
    Stream.fromIterable([{ guest: true, at: 0 }]),
    Stream.fromEffect(
      Effect.sleep(Duration.millis(leaveAt)).pipe(
        Effect.map(() => ({ guest: false, at: leaveAt })),
      ),
    ),
  );

describe("service e2e", () => {
  it.effect("captures one frame from the fake Dahua snapshot server", () =>
    Effect.gen(function* () {
      const jpeg = yield* Effect.promise(() => makeTestJpeg(200));
      const fakeDahua = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startFakeDahua({
            password: secretPassword,
            user: "service",
            channel: 1,
            jpeg,
          }),
        ),
        (fake) => Effect.promise(() => fake.close()),
      );
      const settings = {
        dahuaUrl: new URL(fakeDahua.baseUrl),
        dahuaUser: "service",
        dahuaPassword: Redacted.make(secretPassword),
        dahuaChannel: 1,
        telegramBotToken: Redacted.make("123456:example-token"),
        telegramChatId: 111111111,
        guestZone: { _tag: "Rect" as const, x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
        geminiApiKey: Redacted.make("example-gemini-key"),
      } as Settings;
      const appLayer = makeServiceLayers().pipe(
        Layer.provide(Layer.succeed(SettingsConfig, settings)),
      );
      yield* FrameSource.pipe(Effect.flatMap((source) => source.capture())).pipe(
        Effect.provide(appLayer),
      );
      assert.strictEqual(fakeDahua.requests.length > 0, true);
    }),
  );

  it.effect(
    "sends one wait message, one reminder, stops on tap, and edits on visit end",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const batches = yield* Queue.unbounded<ReadonlyArray<TelegramUpdate>>();
        const queuedClient = (): TelegramClientService => ({
          sendMessage: () => Effect.succeed({ messageId: 1 }),
          editMessageText: () => Effect.void,
          answerCallbackQuery: () => Effect.void,
          getUpdates: () => Queue.take(batches),
        });

        const layers = Layer.mergeAll(
          NotifierTestLive,
          UpdatesLive.pipe(
            Layer.provide(Layer.succeed(TelegramClient, queuedClient())),
            Layer.provide(Layer.succeed(SettingsConfig, chatSettings)),
            Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
          ),
        );

        yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception({
            settings: visitSettings,
            occupancy: guestAt(200_000),
          }).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(1_000);
          yield* TestClock.adjust(1_000);

          let calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), [1]);
          assert.strictEqual(calls.filter((call) => call._tag === "sendWait").length, 1);

          yield* Queue.offer(batches, [
            callbackUpdate(1, chatSettings.telegramChatId, "ack:visit-1000"),
          ]);
          yield* TestClock.adjust(2_000);
          calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), [1]);

          yield* TestClock.adjust(30_000);
          calls = yield* recorder.calls;
          const left = calls.find((call) => call._tag === "edit" && call.kind._tag === "GuestLeft");
          assert(left !== undefined);

          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(layers));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
