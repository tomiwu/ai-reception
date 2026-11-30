import { Clock, Context, Effect, Layer, Ref } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import {
  decideReview,
  emptyReviewPolicyState,
  type RandomSource,
  type ReviewPolicyConfig,
  type ReviewPolicyState,
} from "../core/reviewPolicy.ts";
import type { Zone, ZoneShape } from "../core/zones.ts";
import type { Frame } from "../frames/FrameSource.ts";
import { ImageOps } from "../frames/ImageOps.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import type { GatedZoneLabel } from "../label/GatedLabeler.ts";
import { LabelStore } from "../label/LabelStore.ts";
import {
  parseAlertCallback,
  parseReviewCallback,
  reviewBadData,
  reviewDoneData,
  reviewOkData,
  reviewPickData,
} from "./reviewCallbackData.ts";
import { reviewedCaption, reviewCaption } from "./reviewCaption.ts";
import { TelegramClient, type CallbackQuery, type TelegramError } from "./TelegramClient.ts";

type StoredReview = {
  readonly frameId: string;
  readonly messageId: number;
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly picks: Partial<Record<Zone, number>>;
  readonly stage: "ask" | "pick";
};

export type ReviewConsiderInput = {
  readonly frame: Frame;
  readonly crops: ReadonlyArray<ZoneCrop>;
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly zoneChange?: Zone;
};

type ReviewRuntime = ImageOps | LabelStore | SettingsConfig | TelegramClient;

export interface ReviewService {
  readonly consider: (input: ReviewConsiderInput) => Effect.Effect<void, never, ReviewRuntime>;
  readonly registerAlertFrame: (visitId: string, frameId: string) => Effect.Effect<void>;
  readonly handleCallback: (
    query: CallbackQuery,
  ) => Effect.Effect<void, never, LabelStore | TelegramClient>;
}

export class Review extends Context.Service<Review, ReviewService>()("Review") {}

const initialMarkup = (frameId: string) => ({
  inline_keyboard: [
    [
      { text: "Correct", callback_data: reviewOkData(frameId) },
      { text: "Wrong", callback_data: reviewBadData(frameId) },
    ],
  ],
});

const pickerMarkup = (frameId: string) => ({
  inline_keyboard: [
    [
      { text: "Guest 0", callback_data: reviewPickData(frameId, "guest", 0) },
      { text: "Guest 1", callback_data: reviewPickData(frameId, "guest", 1) },
      { text: "Guest 2+", callback_data: reviewPickData(frameId, "guest", 2) },
    ],
    [
      { text: "Staff 0", callback_data: reviewPickData(frameId, "staff", 0) },
      { text: "Staff 1", callback_data: reviewPickData(frameId, "staff", 1) },
      { text: "Staff 2+", callback_data: reviewPickData(frameId, "staff", 2) },
    ],
    [{ text: "Done", callback_data: reviewDoneData(frameId) }],
  ],
});

const logTelegramFailure = (error: TelegramError) =>
  Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`);

const zoneShapes = (settings: {
  readonly guestZone: ZoneShape;
  readonly staffZone?: ZoneShape;
}): ReadonlyArray<{ readonly zone: Zone; readonly shape: ZoneShape }> =>
  settings.staffZone === undefined
    ? [{ zone: "guest", shape: settings.guestZone }]
    : [
        { zone: "guest", shape: settings.guestZone },
        { zone: "staff", shape: settings.staffZone },
      ];

export const makeReviewLayer = (
  random: RandomSource = { nextInt: (max) => Math.floor(Math.random() * max) },
) =>
  Layer.effect(
    Review,
    Effect.gen(function* () {
      const policyRef = yield* Ref.make<ReviewPolicyState>(emptyReviewPolicyState(0));
      const pendingRef = yield* Ref.make(new Map<string, StoredReview>());
      const alertFrames = yield* Ref.make(new Map<string, string>());

      const policyConfig = (settings: Settings): ReviewPolicyConfig => ({
        lowConfidence: settings.reviewLowConfidence ?? 0.7,
        maxPerHour: settings.reviewMaxPerHour ?? 6,
        samplePerDay: settings.reviewSamplePerDay ?? 4,
      });

      const reviewOn = (settings: Settings) => (settings.telegramReview ?? "off") === "on";

      const saveHuman = (
        frameId: string,
        zone: Zone,
        verdict: "correct" | "wrong",
        persons: number,
        by: string,
      ) =>
        Effect.gen(function* () {
          const labelStore = yield* LabelStore;
          const now = yield* Clock.currentTimeMillis;
          yield* labelStore.saveHuman({
            frameId,
            zone,
            verdict,
            persons,
            by,
            source: "human_explicit",
            channel: "telegram",
            at: now,
          });
        });

      const finishReview = (
        stored: StoredReview,
        finalLabels: ReadonlyArray<{ readonly zone: Zone; readonly persons: number }>,
      ) =>
        Effect.gen(function* () {
          const client = yield* TelegramClient;
          yield* client
            .editMessageCaption({
              messageId: stored.messageId,
              caption: reviewedCaption(finalLabels),
            })
            .pipe(Effect.catchTag("TelegramError", logTelegramFailure));
          yield* client
            .editMessageReplyMarkup({ messageId: stored.messageId })
            .pipe(Effect.catchTag("TelegramError", logTelegramFailure));
          yield* Ref.update(pendingRef, (items) => {
            const next = new Map(items);
            next.delete(stored.frameId);
            return next;
          });
        });

      const handleReview = (query: CallbackQuery, data: ReturnType<typeof parseReviewCallback>) =>
        Effect.gen(function* () {
          const client = yield* TelegramClient;
          if (data === undefined) {
            return;
          }
          const pending = (yield* Ref.get(pendingRef)).get(data.frameId);
          if (pending === undefined) {
            return;
          }
          const by = query.fromName ?? "owner";
          if (data._tag === "Ok") {
            for (const label of pending.labels) {
              yield* saveHuman(data.frameId, label.zone, "correct", label.persons, by);
            }
            yield* finishReview(
              pending,
              pending.labels.map((label) => ({ zone: label.zone, persons: label.persons })),
            );
            return;
          }
          if (data._tag === "Bad") {
            yield* client
              .editMessageReplyMarkup({
                messageId: pending.messageId,
                replyMarkup: pickerMarkup(data.frameId),
              })
              .pipe(Effect.catchTag("TelegramError", logTelegramFailure));
            yield* Ref.update(pendingRef, (items) => {
              const next = new Map(items);
              next.set(data.frameId, { ...pending, stage: "pick", picks: {} });
              return next;
            });
            return;
          }
          if (data._tag === "Pick") {
            const nextPicks = { ...pending.picks, [data.zone]: data.persons };
            yield* Ref.update(pendingRef, (items) => {
              const next = new Map(items);
              next.set(data.frameId, { ...pending, picks: nextPicks, stage: "pick" });
              return next;
            });
            return;
          }
          if (data._tag === "Done") {
            const picks = pending.picks;
            for (const label of pending.labels) {
              const chosen = picks[label.zone];
              if (chosen === undefined) {
                continue;
              }
              yield* saveHuman(data.frameId, label.zone, "wrong", chosen, by);
            }
            const finalLabels = pending.labels.map((label) => ({
              zone: label.zone,
              persons: picks[label.zone] ?? label.persons,
            }));
            yield* finishReview(pending, finalLabels);
          }
        });

      const handleAlert = (query: CallbackQuery, data: ReturnType<typeof parseAlertCallback>) =>
        Effect.gen(function* () {
          if (data === undefined) {
            return;
          }
          const frameId = (yield* Ref.get(alertFrames)).get(data.visitId);
          if (frameId === undefined) {
            return;
          }
          const by = query.fromName ?? "owner";
          if (data._tag === "False") {
            yield* saveHuman(frameId, "guest", "wrong", 0, by);
            return;
          }
          const pending = (yield* Ref.get(pendingRef)).get(frameId);
          const guest = pending?.labels.find((label) => label.zone === "guest");
          const persons = guest?.persons ?? 1;
          yield* saveHuman(frameId, "guest", "correct", persons, by);
        });

      return {
        consider: (input) =>
          Effect.gen(function* () {
            const settings = yield* SettingsConfig;
            if (!reviewOn(settings)) {
              return;
            }
            const client = yield* TelegramClient;
            const imageOps = yield* ImageOps;
            const frameId = String(input.frame.at);
            const now = yield* Clock.currentTimeMillis;
            const decision = yield* Ref.modify(policyRef, (state) => {
              const result = decideReview(
                state,
                policyConfig(settings),
                {
                  frameId,
                  at: input.frame.at,
                  labels: input.labels.map((label) => ({
                    zone: label.zone,
                    persons: label.persons,
                    confidence: label.confidence,
                    reused: label.reused,
                  })),
                  ...(input.zoneChange === undefined ? {} : { zoneChange: input.zoneChange }),
                },
                now,
                random,
              );
              return [result.decision, result.state] as const;
            });
            if (decision._tag === "Skip") {
              return;
            }
            const jpeg = yield* imageOps
              .reviewJpeg({
                jpeg: input.frame.jpeg,
                zones: zoneShapes({
                  guestZone: settings.guestZone,
                  ...(settings.staffZone === undefined ? {} : { staffZone: settings.staffZone }),
                }),
              })
              .pipe(
                Effect.matchEffect({
                  onFailure: (error) =>
                    Effect.logWarning({
                      event: "review_photo_failed",
                      reason: error.reason,
                    }).pipe(Effect.as(undefined)),
                  onSuccess: (value) => Effect.succeed(value),
                }),
              );
            if (jpeg === undefined) {
              return;
            }
            const caption = reviewCaption(
              input.labels.map((label) => ({
                zone: label.zone,
                persons: label.persons,
                confidence: label.confidence,
                model: label.model,
              })),
            );
            const sent = yield* client
              .sendPhoto({
                caption,
                jpeg,
                replyMarkup: initialMarkup(frameId),
              })
              .pipe(
                Effect.catchTag("TelegramError", (error) =>
                  logTelegramFailure(error).pipe(Effect.as(undefined)),
                ),
              );
            if (sent === undefined) {
              return;
            }
            yield* Ref.update(pendingRef, (items) => {
              const next = new Map(items);
              next.set(frameId, {
                frameId,
                messageId: sent.messageId,
                labels: input.labels,
                picks: {},
                stage: "ask",
              });
              return next;
            });
          }),

        registerAlertFrame: (visitId, frameId) =>
          Ref.update(alertFrames, (items) => new Map(items).set(visitId, frameId)),

        handleCallback: (query) =>
          Effect.gen(function* () {
            const reviewData = parseReviewCallback(query.data);
            if (reviewData !== undefined) {
              yield* handleReview(query, reviewData);
              return;
            }
            const alertData = parseAlertCallback(query.data);
            if (alertData !== undefined) {
              yield* handleAlert(query, alertData);
            }
          }),
      };
    }),
  );

export const ReviewLive = makeReviewLayer();

export const ReviewNoop = Layer.succeed(Review, {
  consider: () => Effect.void,
  registerAlertFrame: () => Effect.void,
  handleCallback: () => Effect.void,
});
