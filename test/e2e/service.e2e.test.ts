import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
  Stream,
  type Scope,
} from "effect";
import sharp from "sharp";
import { makeServiceLayers } from "../../src/app/layers.ts";
import { runService } from "../../src/app/service.ts";
import { loadSettings, SettingsConfig } from "../../src/config/Config.ts";
import type { ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { jsonLoggerLayer } from "../../src/logging/jsonLogger.ts";
import { ClientApiEvents } from "../../src/web/api/ClientApiEvents.ts";
import { ClientStateEventSchema } from "../../src/web/api/schemas.ts";
import { startFakeDahua } from "../frames/fakeDahuaServer.ts";
import { startFakeTelegramServer } from "../notify/fakeTelegramServer.ts";

const chatId = 111111111;

const decodeState = Schema.decodeUnknownSync(ClientStateEventSchema);

const grayJpeg = (fill: number): Promise<Uint8Array> =>
  sharp({
    create: { width: 120, height: 80, channels: 3, background: { r: fill, g: fill, b: fill } },
  })
    .jpeg()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer));

const guestLabel = (persons: number): ReadonlyArray<ZoneLabel> => [
  { zone: "guest", persons, confidence: 0.9, model: "test-model", at: 0 },
];

// Polls with real time until `check` is true. Fails after 3 s.
const waitUntil = (check: () => boolean) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry(Schedule.spaced(Duration.millis(20))),
    Effect.timeout(Duration.seconds(5)),
  );

describe("service e2e", () => {
  it.live(
    "sends one wait message and one reminder, stops on tap, edits on visit end, and calls the LLM only when the frame changes",
    () =>
      Effect.gen(function* () {
        const guestFrame = yield* Effect.promise(() => grayJpeg(200));
        const emptyFrame = yield* Effect.promise(() => grayJpeg(40));
        const dahua = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startFakeDahua({
              password: "example-password",
              user: "service",
              channel: 1,
              jpeg: guestFrame,
            }),
          ),
          (fake) => Effect.promise(() => fake.close()),
        );
        const telegram = yield* Effect.acquireRelease(
          Effect.promise(() => startFakeTelegramServer()),
          (fake) => Effect.promise(() => fake.close()),
        );
        const base = yield* loadSettings({
          AI_RECEPTION_DAHUA_URL: dahua.baseUrl,
          AI_RECEPTION_DAHUA_USER: "service",
          AI_RECEPTION_DAHUA_PASSWORD: "example-password",
          AI_RECEPTION_TELEGRAM_BOT_TOKEN: telegram.token,
          AI_RECEPTION_TELEGRAM_CHAT_ID: String(chatId),
          AI_RECEPTION_GUEST_ZONE: "rect:0.1,0.1,0.5,0.5",
          AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
          AI_RECEPTION_OCCUPIED_FRAMES: "1",
          AI_RECEPTION_EMPTY_FRAMES: "1",
          AI_RECEPTION_LABEL_STORE: "off",
          AI_RECEPTION_FACE_BLUR: "off",
          AI_RECEPTION_MOTION_GATE: "off",
          AI_RECEPTION_PERSON_FILTER: "off",
        });
        // The operator settings store writes here, not to ./data.
        const dataDir = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "service-e2e-"))),
          (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
        );
        // Short times in seconds keep the test fast with real time.
        const settings = {
          ...base,
          dataDir,
          frameSeconds: 0.05,
          waitSeconds: 0.2,
          reminderSeconds: 0.4,
          visitGoneSeconds: 5,
          visitReopenCooldownSeconds: 0.2,
          httpPort: 0,
          clientToken: Redacted.make("example-bar-api-token-24chars-min"),
        };
        const labeler = LabelerTest([
          guestLabel(1),
          guestLabel(1),
          guestLabel(1),
          guestLabel(1),
          guestLabel(1),
          guestLabel(0),
        ]);
        const layers = Layer.mergeAll(
          makeServiceLayers({ telegramApiBase: telegram.baseUrl, labelerLayer: labeler }),
          labeler,
          jsonLoggerLayer("error"),
        ).pipe(Layer.provideMerge(Layer.succeed(SettingsConfig, settings)));

        const bodies = (method: string): Array<Record<string, unknown>> =>
          telegram.requests
            .filter((request) => request.method === method)
            .map((request) => JSON.parse(request.body) as Record<string, unknown>);
        const texts = (method: string): Array<unknown> => bodies(method).map((body) => body.text);
        const checks = Effect.gen(function* () {
          const recorder = yield* LabelerTestRecorder;

          const outboundBodies = (): Array<string> =>
            telegram.requests
              .filter(
                (request) => request.method === "sendMessage" || request.method === "sendPhoto",
              )
              .map((request) => request.body);
          const hasWaitAlert = (): boolean =>
            outboundBodies().some((body) => body.includes("Guest waiting at the reception"));
          const waitTexts = (): Array<string> =>
            outboundBodies().flatMap((body) => {
              if (body.includes("Guest waiting at the reception")) {
                const json = (() => {
                  try {
                    return JSON.parse(body) as { text?: string };
                  } catch {
                    return undefined;
                  }
                })();
                if (json?.text !== undefined) {
                  return [json.text];
                }
                const match = /caption=([^&]+)/.exec(body);
                return match === null
                  ? ["Guest waiting at the reception"]
                  : [decodeURIComponent(match[1]?.replace(/\+/g, " ") ?? "")];
              }
              return [];
            });
          yield* waitUntil(hasWaitAlert);
          yield* Effect.sleep(Duration.millis(2_500));
          const reminderSeen = texts("sendMessage").some((text) =>
            /^Reminder 1\/5: guest still waiting/.test(String(text)),
          );
          assert.isTrue(
            reminderSeen,
            `telegram outbound: ${JSON.stringify(telegram.requests.map((r) => r.method))}`,
          );
          assert.match(waitTexts()[0] ?? "", /^Guest waiting at the reception/);
          const reminder = bodies("sendMessage").find((body) =>
            /^Reminder 1\/5:/.test(String(body.text)),
          );
          assert.match(String(reminder?.text), /^Reminder 1\/5: guest still waiting/);

          // The client API and the visit machine share one visit state.
          const clientApi = yield* ClientApiEvents;
          const first = yield* clientApi.subscribe.pipe(Stream.runHead);
          const state = decodeState(Option.getOrUndefined(first)?.data);
          assert.match(String(state.alert?.alertId), /^visit-/);

          const waitBody =
            telegram.requests.find((request) => request.method === "sendPhoto") ??
            bodies("sendMessage").find((body) =>
              /^Guest waiting at the reception/.test(String(body.text)),
            );
          const markup = (
            waitBody !== undefined && "reply_markup" in waitBody ? waitBody.reply_markup : undefined
          ) as { inline_keyboard: Array<Array<{ callback_data: string }>> } | undefined;
          assert(markup !== undefined);
          telegram.pushUpdate({
            update_id: 1,
            callback_query: {
              id: "cq-1",
              data: markup.inline_keyboard[0]?.[0]?.callback_data,
              from: { first_name: "Anna" },
              message: { message_id: 1, chat: { id: chatId } },
            },
          });
          yield* waitUntil(() =>
            texts("editMessageText").some((text) => /^Coming: Anna/.test(String(text))),
          );

          // More than one reminder interval: no new reminder after the tap.
          yield* Effect.sleep(Duration.millis(600));
          assert.strictEqual(waitTexts().length, 1);
          assert.strictEqual(
            texts("sendMessage").filter((text) => /^Reminder 1\/5:/.test(String(text))).length,
            1,
          );
          // Many frames on a still scene: one label call and one alert-confirm call.
          assert.isAtLeast(dahua.requests.length, 10);
          assert.strictEqual(yield* recorder.callCount, 2);

          dahua.setJpeg(emptyFrame);
          yield* Effect.sleep(Duration.millis(600));
          assert.strictEqual(yield* recorder.callCount, 3);
          assert.strictEqual(
            waitTexts().length +
              texts("sendMessage").filter((text) => /^Reminder 1\/5:/.test(String(text))).length,
            2,
          );
          assert.isUndefined(
            bodies("sendMessage").find((body) => /^Guest left at/.test(String(body.text))),
          );
        });

        yield* Effect.gen(function* () {
          const service = yield* Effect.forkScoped(runService);
          yield* Effect.yieldNow;
          yield* checks;
          yield* Fiber.interrupt(service);
        }).pipe(Effect.provide(layers));
      }) as Effect.Effect<void, unknown, Scope.Scope>,
    10_000,
  );
});
