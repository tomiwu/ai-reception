import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Redacted, Ref, type Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { LabelStore, makeLabelStore } from "../../src/label/LabelStore.ts";
import { makeReviewLayer, Review, type ReviewConsiderInput } from "../../src/notify/Review.ts";
import { ActiveVisit, Updates, UpdatesLive } from "../../src/notify/Updates.ts";
import {
  makeTelegramClientLayer,
  TelegramClient,
  type CallbackQuery,
} from "../../src/notify/TelegramClient.ts";
import {
  alertFalseData,
  reviewBadData,
  reviewDoneData,
  reviewOkData,
  reviewPickData,
} from "../../src/notify/reviewCallbackData.ts";
import { type FakeTelegramServer, startFakeTelegramServer } from "./fakeTelegramServer.ts";

const tinyJpeg = () =>
  Effect.promise(() =>
    sharp({
      create: { width: 16, height: 12, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  );

const baseSettings = (dir: string, review: "on" | "off"): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatId: 111111111,
  guestZone: { _tag: "Rect", x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
  staffZone: { _tag: "Rect", x: 0.55, y: 0.1, w: 0.4, h: 0.4 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir: dir,
  labelStore: "all",
  telegramReview: review,
  reviewMaxPerHour: 6,
  reviewLowConfidence: 0.7,
  reviewSamplePerDay: 4,
});

const labels = (confidence: number, reused = false) =>
  [
    {
      zone: "guest" as const,
      persons: 1,
      confidence,
      model: "gemini-flash-lite-latest",
      at: 1_000,
      reused,
    },
    {
      zone: "staff" as const,
      persons: 0,
      confidence: 0.91,
      model: "gemini-flash-lite-latest",
      at: 1_000,
      reused,
    },
  ] as const;

const considerInput = (jpeg: Uint8Array): ReviewConsiderInput => ({
  frame: { jpeg, at: 1_000 },
  crops: [],
  labels: [...labels(0.62)],
});

const callback = (data: string): CallbackQuery => ({
  id: "cq-1",
  data,
  chatId: 111111111,
  messageId: 50,
  fromName: "owner",
});

const reviewStack = (
  settings: Settings,
  fake: FakeTelegramServer,
  random: { nextInt: (max: number) => number },
) => {
  const settingsLayer = Layer.succeed(SettingsConfig, settings);
  const telegram = makeTelegramClientLayer(fake.baseUrl).pipe(
    Layer.provide(settingsLayer),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(ImageOpsLive, makeLabelStore(), makeReviewLayer(random), telegram).pipe(
    Layer.provideMerge(settingsLayer),
  );
};

const multipartHasJpeg = (contentType: string | undefined, bodyBytes: Uint8Array): boolean => {
  if (contentType === undefined) {
    return false;
  }
  const text = new TextDecoder().decode(bodyBytes);
  return contentType.includes("multipart") && text.includes('filename="snapshot.jpg"');
};

describe("Review", () => {
  it.effect(
    "with review off sends no photo",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-off-")));
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const settings = baseSettings(dir, "off");
        const layer = reviewStack(settings, fake, { nextInt: () => 0 });
        yield* Effect.gen(function* () {
          const review = yield* Review;
          const jpeg = yield* tinyJpeg();
          yield* review.consider(considerInput(jpeg));
        }).pipe(Effect.provide(layer));
        expect(fake.requests.some((request) => request.method === "sendPhoto")).toBe(false);
        yield* Effect.promise(() => fake.close());
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "sends sendPhoto with caption, multipart jpeg and Correct / Wrong buttons",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-send-")));
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const settings = baseSettings(dir, "on");
        const layer = reviewStack(settings, fake, { nextInt: () => 99 });
        yield* Effect.gen(function* () {
          const review = yield* Review;
          const jpeg = yield* tinyJpeg();
          yield* review.consider({
            ...considerInput(jpeg),
            labels: [...labels(0.62)],
          });
        }).pipe(Effect.provide(layer));
        const photo = fake.requests.find((request) => request.method === "sendPhoto");
        expect(photo).toBeDefined();
        expect(multipartHasJpeg(photo?.contentType, photo?.bodyBytes ?? new Uint8Array())).toBe(
          true,
        );
        const body = photo?.body ?? "";
        expect(body).toContain("Guest zone: 1 person (0.62, gemini-flash-lite-latest)");
        expect(body).toContain("Staff zone: 0 (0.91, gemini-flash-lite-latest)");
        expect(body).toContain('"text":"Correct"');
        expect(body).toContain(reviewOkData("1000"));
        expect(body).toContain(reviewBadData("1000"));
        yield* Effect.promise(() => fake.close());
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "Correct saves human labels and overrides store read",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-ok-")));
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const settings = baseSettings(dir, "on");
        const layer = reviewStack(settings, fake, { nextInt: () => 99 });
        yield* Effect.gen(function* () {
          const review = yield* Review;
          const store = yield* LabelStore;
          const jpeg = yield* tinyJpeg();
          yield* store.save({
            frame: { jpeg, at: 1_000 },
            crops: [],
            labels: [...labels(0.62)],
            gate: { reason: "changed" },
            zones: {
              guest: settings.guestZone,
              staff: settings.staffZone as NonNullable<Settings["staffZone"]>,
            },
          });
          yield* review.consider(considerInput(jpeg));
          yield* review.handleCallback(callback(reviewOkData("1000")));
          const merged = yield* store.read("1000");
          expect(merged?.find((item) => item.zone === "guest")?.labelSource).toBe("human_explicit");
          expect(merged?.find((item) => item.zone === "staff")?.labelSource).toBe("human_explicit");
        }).pipe(Effect.provide(layer));
        const edit = fake.requests.find((request) => request.method === "editMessageCaption");
        expect(edit?.body).toContain("Reviewed:");
        yield* Effect.promise(() => fake.close());
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "Wrong opens picker then saves picked labels",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-wrong-")));
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const settings = baseSettings(dir, "on");
        const layer = reviewStack(settings, fake, { nextInt: () => 99 });
        yield* Effect.gen(function* () {
          const review = yield* Review;
          const store = yield* LabelStore;
          const jpeg = yield* tinyJpeg();
          yield* store.save({
            frame: { jpeg, at: 1_000 },
            crops: [],
            labels: [...labels(0.62)],
            gate: { reason: "changed" },
            zones: {
              guest: settings.guestZone,
              staff: settings.staffZone as NonNullable<Settings["staffZone"]>,
            },
          });
          yield* review.consider(considerInput(jpeg));
          yield* review.handleCallback(callback(reviewBadData("1000")));
          yield* review.handleCallback(callback(reviewPickData("1000", "guest", 0)));
          yield* review.handleCallback(callback(reviewPickData("1000", "staff", 1)));
          yield* review.handleCallback(callback(reviewDoneData("1000")));
          const merged = yield* store.read("1000");
          expect(merged?.find((item) => item.zone === "guest")?.persons).toBe(0);
          expect(merged?.find((item) => item.zone === "staff")?.persons).toBe(1);
        }).pipe(Effect.provide(layer));
        const picker = fake.requests.find((request) => request.method === "editMessageReplyMarkup");
        expect(picker?.body).toContain("Guest 0");
        yield* Effect.promise(() => fake.close());
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "False alert writes guest 0 human label",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-alert-")));
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const settings = baseSettings(dir, "on");
        const layer = reviewStack(settings, fake, { nextInt: () => 99 });
        yield* Effect.gen(function* () {
          const review = yield* Review;
          const store = yield* LabelStore;
          const jpeg = yield* tinyJpeg();
          yield* store.save({
            frame: { jpeg, at: 1_000 },
            crops: [],
            labels: [...labels(0.62)],
            gate: { reason: "changed" },
            zones: {
              guest: settings.guestZone,
              staff: settings.staffZone as NonNullable<Settings["staffZone"]>,
            },
          });
          yield* review.registerAlertFrame("visit-1000", "1000");
          yield* review.handleCallback({
            id: "cq-2",
            data: alertFalseData("visit-1000"),
            chatId: 111111111,
            fromName: "owner",
          });
          const merged = yield* store.read("1000");
          expect(merged?.find((item) => item.zone === "guest")?.persons).toBe(0);
          expect(merged?.find((item) => item.zone === "guest")?.labelSource).toBe("human_explicit");
        }).pipe(Effect.provide(layer));
        yield* Effect.promise(() => fake.close());
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "ignores review taps from another chat in Updates",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "review-chat-")));
        const settings = baseSettings(dir, "on");
        const activeVisit = yield* Ref.make(Option.none<string>());
        const reviewLayer = makeReviewLayer({ nextInt: () => 99 }).pipe(
          Layer.provideMerge(Layer.mergeAll(ImageOpsLive, makeLabelStore())),
          Layer.provide(Layer.succeed(SettingsConfig, settings)),
        );
        const layer = UpdatesLive.pipe(
          Layer.provide(reviewLayer),
          Layer.provide(Layer.succeed(SettingsConfig, settings)),
          Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
          Layer.provide(
            Layer.succeed(TelegramClient, {
              sendMessage: () => Effect.succeed({ messageId: 1 }),
              sendPhoto: () => Effect.succeed({ messageId: 1 }),
              editMessageText: () => Effect.void,
              editMessageCaption: () => Effect.void,
              editMessageReplyMarkup: () => Effect.void,
              answerCallbackQuery: () => Effect.void,
              getUpdates: () =>
                Effect.succeed([
                  {
                    updateId: 1,
                    callbackQuery: {
                      id: "cq-other",
                      data: reviewOkData("1000"),
                      chatId: 222222222,
                      fromName: "other",
                    },
                  },
                ]),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
        }).pipe(Effect.provide(layer));
        yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
