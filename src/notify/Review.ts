import { Clock, Context, Effect, Layer, Option, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decideReview,
  emptyReviewPolicyState,
  type RandomSource,
  type ReviewPolicyConfig,
} from "../core/reviewPolicy.ts";
import { configuredZones, type Zone } from "../core/zones.ts";
import type { Frame } from "../frames/FrameSource.ts";
import { ImageOps } from "../frames/ImageOps.ts";
import type { GatedZoneLabel } from "../label/GatedLabeler.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { FeedbackSink } from "../web/api/FeedbackSink.ts";
import {
  type AlertCallback,
  parseAlertCallback,
  parseReviewCallback,
  type ReviewCallback,
  reviewBadData,
  reviewDoneData,
  reviewOkData,
  reviewPickData,
} from "./reviewCallbackData.ts";
import { countText, reviewCaption, reviewedCaption, zoneTitle } from "./reviewCaption.ts";
import { type CallbackQuery, TelegramClient, type TelegramError } from "./TelegramClient.ts";

type PendingReview = {
  readonly messageId: number;
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly picks: Partial<Record<Zone, number>>;
};

export type ReviewConsiderInput = {
  readonly frame: Frame;
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly localLabels?: ReadonlyArray<{ readonly zone: Zone; readonly persons: number }>;
  readonly zoneChange?: Zone;
};

export interface ReviewService {
  // Sends the frame for review when the review policy chooses it.
  readonly consider: (input: ReviewConsiderInput) => Effect.Effect<void>;
  // Keeps the frame that started the wait of a visit, for the alert feedback buttons.
  readonly registerAlertFrame: (visitId: string, frameId: string) => Effect.Effect<void>;
  // Handles a tap on a review button or on an alert feedback button.
  readonly handleCallback: (query: CallbackQuery) => Effect.Effect<void>;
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

const pickerMarkup = (frameId: string, zones: ReadonlyArray<Zone>) => ({
  inline_keyboard: [
    ...zones.map((zone) =>
      [0, 1, 2].map((persons) => ({
        text: `${zoneTitle(zone)} ${countText(persons)}`,
        callback_data: reviewPickData(frameId, zone, persons),
      })),
    ),
    [{ text: "Done", callback_data: reviewDoneData(frameId) }],
  ],
});

const logTelegramFailure = (error: TelegramError) =>
  Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`);

const ignoreTelegramError = (effect: Effect.Effect<void, TelegramError>) =>
  effect.pipe(Effect.catchTag("TelegramError", logTelegramFailure));

export const makeReviewLayer = (
  random: RandomSource = { nextInt: (max) => Math.floor(Math.random() * max) },
): Layer.Layer<Review, never, ImageOps | LabelStore | SettingsConfig | TelegramClient> =>
  Layer.effect(
    Review,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const client = yield* TelegramClient;
      const labelStore = yield* LabelStore;
      const imageOps = yield* ImageOps;
      const reviewOn = settings.telegramReview === "on";
      const policyConfig: ReviewPolicyConfig = {
        lowConfidence: settings.reviewLowConfidence ?? 0.7,
        maxPerHour: settings.reviewMaxPerHour ?? 6,
        samplePerDay: settings.reviewSamplePerDay ?? 4,
      };
      const zones = configuredZones(settings);
      const policyRef = yield* Ref.make(emptyReviewPolicyState(0));
      const pendingRef = yield* Ref.make(new Map<string, PendingReview>());
      const alertFrames = yield* Ref.make(new Map<string, string>());

      const saveHuman = (
        frameId: string,
        zone: Zone,
        verdict: "correct" | "wrong",
        persons: number,
        by: string,
      ) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* labelStore.saveHuman({
            frameId,
            zone,
            verdict,
            persons,
            by,
            source: "human_explicit",
            channel: "telegram",
            at,
          });
        });

      const setPending = (frameId: string, pending: PendingReview) =>
        Ref.update(pendingRef, (items) => new Map(items).set(frameId, pending));

      // Shows the final labels in the caption and removes the buttons.
      const finishReview = (frameId: string, pending: PendingReview) =>
        Effect.gen(function* () {
          const finalLabels = pending.labels.map((label) => ({
            zone: label.zone,
            persons: pending.picks[label.zone] ?? label.persons,
          }));
          yield* ignoreTelegramError(
            client.editMessageCaption({
              messageId: pending.messageId,
              audience: "review",
              caption: reviewedCaption(finalLabels),
            }),
          );
          yield* ignoreTelegramError(
            client.editMessageReplyMarkup({ messageId: pending.messageId, audience: "review" }),
          );
          yield* Ref.update(pendingRef, (items) => {
            const next = new Map(items);
            next.delete(frameId);
            return next;
          });
        });

      const handleReview = (data: ReviewCallback, by: string) =>
        Effect.gen(function* () {
          const { frameId } = data;
          const pending = (yield* Ref.get(pendingRef)).get(frameId);
          if (pending === undefined) {
            return;
          }
          switch (data._tag) {
            case "Ok":
              for (const label of pending.labels) {
                yield* saveHuman(frameId, label.zone, "correct", label.persons, by);
              }
              yield* finishReview(frameId, { ...pending, picks: {} });
              return;
            case "Bad":
              yield* ignoreTelegramError(
                client.editMessageReplyMarkup({
                  messageId: pending.messageId,
                  audience: "review",
                  replyMarkup: pickerMarkup(
                    frameId,
                    pending.labels.map((label) => label.zone),
                  ),
                }),
              );
              return;
            case "Pick":
              if (!pending.labels.some((label) => label.zone === data.zone)) {
                return;
              }
              yield* saveHuman(frameId, data.zone, "wrong", data.persons, by);
              yield* setPending(frameId, {
                ...pending,
                picks: { ...pending.picks, [data.zone]: data.persons },
              });
              return;
            case "Done":
              yield* finishReview(frameId, pending);
          }
        });

      const handleAlert = (data: AlertCallback, by: string) =>
        Effect.gen(function* () {
          const frameId = (yield* Ref.get(alertFrames)).get(data.visitId);
          if (frameId === undefined) {
            return;
          }
          // With a feedback sink, the sink writes the record and the labels of all alert frames.
          const sink = yield* Effect.serviceOption(FeedbackSink);
          if (Option.isSome(sink)) {
            yield* sink.value.record({
              alertId: data.visitId,
              action: data._tag === "False" ? "false_alert" : "correct_alert",
              channel: "telegram",
              by,
              at: yield* Clock.currentTimeMillis,
            });
            return;
          }
          if (data._tag === "False") {
            yield* saveHuman(frameId, "guest", "wrong", 0, by);
            return;
          }
          // A correct alert means at least one guest. Keep a higher stored count.
          const stored = yield* labelStore.read(frameId);
          const guest = stored?.find((label) => label.zone === "guest");
          yield* saveHuman(frameId, "guest", "correct", Math.max(1, guest?.persons ?? 1), by);
        });

      const sendPhoto = (frameId: string, input: ReviewConsiderInput) =>
        Effect.gen(function* () {
          const jpeg = yield* imageOps.reviewJpeg({ jpeg: input.frame.jpeg, zones }).pipe(
            Effect.tapError((error) =>
              Effect.logWarning({ event: "review_photo_failed", reason: error.reason }),
            ),
            Effect.option,
          );
          if (Option.isNone(jpeg)) {
            return;
          }
          const sent = yield* client
            .sendPhoto({
              caption: reviewCaption(input.labels),
              jpeg: jpeg.value,
              replyMarkup: initialMarkup(frameId),
              audience: "review",
            })
            .pipe(Effect.tapError(logTelegramFailure), Effect.option);
          if (Option.isSome(sent)) {
            yield* setPending(frameId, {
              messageId: sent.value.messageId,
              labels: input.labels,
              picks: {},
            });
          }
        });

      return {
        consider: (input) =>
          Effect.gen(function* () {
            if (!reviewOn) {
              return;
            }
            const frameId = String(input.frame.at);
            const now = yield* Clock.currentTimeMillis;
            const decision = yield* Ref.modify(policyRef, (state) => {
              const result = decideReview(
                state,
                policyConfig,
                {
                  frameId,
                  labels: input.labels,
                  ...(input.localLabels === undefined ? {} : { localLabels: input.localLabels }),
                  ...(input.zoneChange === undefined ? {} : { zoneChange: input.zoneChange }),
                },
                now,
                random,
              );
              return [result.decision, result.state] as const;
            });
            if (decision._tag === "Send") {
              yield* sendPhoto(frameId, input);
            }
          }),

        registerAlertFrame: (visitId, frameId) =>
          Ref.update(alertFrames, (items) => new Map(items).set(visitId, frameId)),

        handleCallback: (query) => {
          const by = query.fromName ?? "owner";
          const review = parseReviewCallback(query.data);
          if (review !== undefined) {
            return handleReview(review, by);
          }
          const alert = parseAlertCallback(query.data);
          return alert === undefined ? Effect.void : handleAlert(alert, by);
        },
      };
    }),
  );

export const ReviewLive = makeReviewLayer();

export const ReviewNoop = Layer.succeed(Review, {
  consider: () => Effect.void,
  registerAlertFrame: () => Effect.void,
  handleCallback: () => Effect.void,
});
