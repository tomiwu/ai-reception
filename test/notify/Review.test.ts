import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import type { GatedZoneLabel } from "../../src/label/GatedLabeler.ts";
import {
  LabelStore,
  type LabelStoreHumanInput,
  makeLabelStore,
} from "../../src/label/LabelStore.ts";
import { makeReviewLayer, Review } from "../../src/notify/Review.ts";
import {
  alertCorrectData,
  alertFalseData,
  reviewBadData,
  reviewDoneData,
  reviewOkData,
  reviewPickData,
} from "../../src/notify/reviewCallbackData.ts";
import { makeTelegramClientLayer } from "../../src/notify/TelegramClient.ts";
import { type FakeTelegramServer, startFakeTelegramServer } from "./fakeTelegramServer.ts";

const CHAT_ID = 111111111;

const tinyJpeg = Effect.promise(() =>
  sharp({
    create: { width: 16, height: 12, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .jpeg()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer)),
);

const guestZone = { _tag: "Rect", x: 0.1, y: 0.1, w: 0.4, h: 0.4 } as const;
const staffZone = { _tag: "Rect", x: 0.55, y: 0.1, w: 0.4, h: 0.4 } as const;

const settingsFor = (dir: string, review: "on" | "off"): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [CHAT_ID],
  guestZone,
  staffZone,
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir: dir,
  labelStore: "all",
  telegramReview: review,
  reviewMaxPerHour: 6,
  reviewLowConfidence: 0.7,
  reviewSamplePerDay: 4,
});

const label = (
  zone: "guest" | "staff",
  persons: number,
  confidence: number,
  at = 1_000,
): GatedZoneLabel => ({
  zone,
  persons,
  confidence,
  model: "gemini-flash-lite-latest",
  at,
  reused: false,
});

// The guest label has a low confidence, so the policy sends the frame.
const lowConfidenceLabels = (at = 1_000) => [
  label("guest", 1, 0.62, at),
  label("staff", 0, 0.91, at),
];

const tap = (data: string) => ({
  id: "cq-1",
  data,
  chatId: CHAT_ID,
  messageId: 50,
  fromName: "owner",
});

type Harness = {
  readonly fake: FakeTelegramServer;
  readonly saved: ReadonlyArray<LabelStoreHumanInput>;
};

// A temp label store, the fake Telegram server and the Review layer. The label store
// records each human label that Review writes.
const withReview = <A, E>(
  review: "on" | "off",
  use: (harness: Harness) => Effect.Effect<A, E, Review | LabelStore>,
  settingsExtra?: Partial<Settings>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => ({
      dir: await mkdtemp(join(tmpdir(), "review-")),
      fake: await startFakeTelegramServer(),
    })),
    ({ dir, fake }) => {
      const saved: Array<LabelStoreHumanInput> = [];
      const settings = { ...settingsFor(dir, review), ...settingsExtra };
      const settingsLayer = Layer.succeed(SettingsConfig, settings);
      const recordingStore = Layer.effect(
        LabelStore,
        Effect.map(LabelStore, (store) => ({
          ...store,
          saveHuman: (input: LabelStoreHumanInput) =>
            Effect.sync(() => saved.push(input)).pipe(Effect.andThen(store.saveHuman(input))),
        })),
      ).pipe(Layer.provide(makeLabelStore()));
      const telegram = makeTelegramClientLayer(fake.baseUrl).pipe(
        Layer.provide(FetchHttpClient.layer),
      );
      const layer = makeReviewLayer({ nextInt: () => 99 }).pipe(
        Layer.provideMerge(Layer.mergeAll(ImageOpsLive, recordingStore, telegram)),
        Layer.provide(settingsLayer),
      );
      return use({ fake, saved }).pipe(Effect.provide(layer));
    },
    ({ dir, fake }) =>
      Effect.promise(async () => {
        await fake.close();
        await rm(dir, { recursive: true, force: true });
      }),
  );

const storeFrame = Effect.gen(function* () {
  const store = yield* LabelStore;
  const jpeg = yield* tinyJpeg;
  yield* store.save({
    frame: { jpeg, at: 1_000 },
    crops: [],
    labels: lowConfidenceLabels(),
    gate: { reason: "changed" },
    zones: { guest: guestZone, staff: staffZone },
  });
});

const considerLowConfidence = (at = 1_000) =>
  Effect.gen(function* () {
    const review = yield* Review;
    const jpeg = yield* tinyJpeg;
    yield* review.consider({ frame: { jpeg, at }, labels: lowConfidenceLabels(at) });
  });

const requestsOf = (fake: FakeTelegramServer, method: string) =>
  fake.requests.filter((request) => request.method === method);

const mergedLabel = (frameId: string, zone: "guest" | "staff") =>
  Effect.gen(function* () {
    const store = yield* LabelStore;
    const merged = yield* store.read(frameId);
    return merged?.find((item) => item.zone === zone);
  });

describe("Review", () => {
  it.effect("sends and edits review photos only in the review chats", () =>
    withReview(
      "on",
      ({ fake }) =>
        Effect.gen(function* () {
          yield* storeFrame;
          yield* considerLowConfidence();
          const photos = requestsOf(fake, "sendPhoto");
          expect(photos).toHaveLength(1);
          expect(photos[0]?.body).toContain(String(CHAT_ID));
          expect(photos[0]?.body).not.toContain("222222222");
          const review = yield* Review;
          yield* review.handleCallback(tap(reviewOkData("1000")));
          const edits = [
            ...requestsOf(fake, "editMessageCaption"),
            ...requestsOf(fake, "editMessageReplyMarkup"),
          ];
          expect(edits).toHaveLength(2);
          for (const edit of edits) {
            expect(edit.body).toContain(`"chat_id":${CHAT_ID}`);
          }
        }),
      {
        telegramChatIds: [222222222],
        telegramAlertChatIds: [222222222],
        telegramReviewChatIds: [CHAT_ID],
      },
    ),
  );

  it.effect("sends a high-confidence frame when the local label disagrees", () =>
    withReview("on", ({ fake }) =>
      Effect.gen(function* () {
        const review = yield* Review;
        const jpeg = yield* tinyJpeg;
        const sure = [label("guest", 1, 0.95), label("staff", 0, 0.95)];
        yield* review.consider({ frame: { jpeg, at: 1_000 }, labels: sure });
        expect(requestsOf(fake, "sendPhoto")).toHaveLength(0);
        yield* review.consider({
          frame: { jpeg, at: 2_000 },
          labels: [label("guest", 1, 0.95, 2_000), label("staff", 0, 0.95, 2_000)],
          localLabels: [{ zone: "guest", persons: 0 }],
        });
        expect(requestsOf(fake, "sendPhoto")).toHaveLength(1);
      }),
    ),
  );

  it.effect("with review off sends no photo", () =>
    withReview("off", ({ fake }) =>
      Effect.gen(function* () {
        yield* considerLowConfidence();
        expect(fake.requests).toEqual([]);
      }),
    ),
  );

  it.effect("sends one multipart sendPhoto with the caption and Correct / Wrong buttons", () =>
    withReview("on", ({ fake }) =>
      Effect.gen(function* () {
        yield* considerLowConfidence();
        yield* considerLowConfidence();
        const photos = requestsOf(fake, "sendPhoto");
        expect(photos).toHaveLength(1);
        const photo = photos[0];
        expect(photo?.contentType).toContain("multipart/form-data");
        expect(photo?.body).toContain('filename="snapshot.jpg"');
        expect(photo?.body).toContain("Guest zone: 1 person (0.62, gemini-flash-lite-latest)");
        expect(photo?.body).toContain("Staff zone: 0 (0.91, gemini-flash-lite-latest)");
        expect(photo?.body).toContain('"text":"Correct"');
        expect(photo?.body).toContain('"text":"Wrong"');
        expect(photo?.body).toContain(reviewOkData("1000"));
        expect(photo?.body).toContain(reviewBadData("1000"));
      }),
    ),
  );

  it.effect("sends at most REVIEW_MAX_PER_HOUR review messages", () =>
    withReview("on", ({ fake }) =>
      Effect.gen(function* () {
        for (let index = 1; index <= 8; index++) {
          yield* considerLowConfidence(index * 1_000);
        }
        expect(requestsOf(fake, "sendPhoto")).toHaveLength(6);
      }),
    ),
  );

  it.effect("Correct writes correct human labels that override the LLM labels", () =>
    withReview("on", ({ fake, saved }) =>
      Effect.gen(function* () {
        const review = yield* Review;
        yield* storeFrame;
        yield* considerLowConfidence();
        yield* review.handleCallback(tap(reviewOkData("1000")));
        expect(saved.map(({ zone, verdict, persons }) => ({ zone, verdict, persons }))).toEqual([
          { zone: "guest", verdict: "correct", persons: 1 },
          { zone: "staff", verdict: "correct", persons: 0 },
        ]);
        expect((yield* mergedLabel("1000", "guest"))?.labelSource).toBe("human_explicit");
        expect((yield* mergedLabel("1000", "staff"))?.labelSource).toBe("human_explicit");
        expect(requestsOf(fake, "editMessageCaption")[0]?.body).toContain(
          "Reviewed: guest 1, staff 0",
        );
        const removeButtons = requestsOf(fake, "editMessageReplyMarkup")[0]?.body;
        expect(removeButtons).toBeDefined();
        expect(removeButtons).not.toContain("reply_markup");
        // A second tap after the answer writes nothing.
        yield* review.handleCallback(tap(reviewOkData("1000")));
        expect(saved).toHaveLength(2);
      }),
    ),
  );

  it.effect("Wrong shows the label picker, and each pick writes a human label", () =>
    withReview("on", ({ fake, saved }) =>
      Effect.gen(function* () {
        const review = yield* Review;
        yield* storeFrame;
        yield* considerLowConfidence();
        yield* review.handleCallback(tap(reviewBadData("1000")));
        const picker = requestsOf(fake, "editMessageReplyMarkup")[0]?.body ?? "";
        for (const text of ["Guest 0", "Guest 1", "Guest 2+", "Staff 0", "Staff 1", "Staff 2+"]) {
          expect(picker).toContain(`"text":"${text}"`);
        }
        expect(picker).toContain(reviewDoneData("1000"));

        yield* review.handleCallback(tap(reviewPickData("1000", "guest", 0)));
        expect((yield* mergedLabel("1000", "guest"))?.persons).toBe(0);
        yield* review.handleCallback(tap(reviewPickData("1000", "staff", 1)));
        expect((yield* mergedLabel("1000", "staff"))?.persons).toBe(1);
        expect(saved.map(({ zone, verdict, persons }) => ({ zone, verdict, persons }))).toEqual([
          { zone: "guest", verdict: "wrong", persons: 0 },
          { zone: "staff", verdict: "wrong", persons: 1 },
        ]);

        yield* review.handleCallback(tap(reviewDoneData("1000")));
        expect(requestsOf(fake, "editMessageCaption")[0]?.body).toContain(
          "Reviewed: guest 0, staff 1",
        );
        expect(requestsOf(fake, "editMessageReplyMarkup")).toHaveLength(2);
      }),
    ),
  );

  it.effect("the picker shows only the zones of the frame", () =>
    withReview("on", ({ fake, saved }) =>
      Effect.gen(function* () {
        const review = yield* Review;
        const jpeg = yield* tinyJpeg;
        yield* review.consider({ frame: { jpeg, at: 1_000 }, labels: [label("guest", 1, 0.3)] });
        yield* review.handleCallback(tap(reviewBadData("1000")));
        expect(requestsOf(fake, "editMessageReplyMarkup")[0]?.body).not.toContain("Staff");
        yield* review.handleCallback(tap(reviewPickData("1000", "staff", 1)));
        expect(saved).toEqual([]);
      }),
    ),
  );

  it.effect("False alert writes guest 0, Correct alert writes correct for the guest zone", () =>
    withReview("on", ({ saved }) =>
      Effect.gen(function* () {
        const review = yield* Review;
        yield* storeFrame;
        yield* review.registerAlertFrame("visit-11000", "1000");
        yield* review.handleCallback(tap(alertFalseData("visit-11000")));
        expect((yield* mergedLabel("1000", "guest"))?.persons).toBe(0);
        yield* review.handleCallback(tap(alertCorrectData("visit-11000")));
        // A tap for a visit with no frame writes nothing.
        yield* review.handleCallback(tap(alertFalseData("visit-unknown")));
        expect(
          saved.map(({ frameId, zone, verdict, persons }) => ({ frameId, zone, verdict, persons })),
        ).toEqual([
          { frameId: "1000", zone: "guest", verdict: "wrong", persons: 0 },
          { frameId: "1000", zone: "guest", verdict: "correct", persons: 1 },
        ]);
      }),
    ),
  );
});
