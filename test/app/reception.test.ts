import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, Option, Ref, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { runReception } from "../../src/app/reception.js";
import type { VisitSettings } from "../../src/core/visit.js";
import { Notifier, type NotifierService } from "../../src/notify/Notifier.js";
import {
  NotifierTestLive,
  NotifierTestRecorder,
  type RecordedNotifierCall,
} from "../../src/notify/NotifierTest.js";
import { TelegramError } from "../../src/notify/TelegramClient.js";
import { ActiveVisit } from "../../src/notify/Updates.js";
import { UpdatesTestLive, UpdatesTestScript } from "../../src/notify/UpdatesTest.js";

const settings: VisitSettings = {
  waitSeconds: 10_000,
  emptySeconds: 15_000,
  reminderSeconds: 60_000,
  maxReminders: 5,
};

const receptionLayers = (
  activeVisit: Ref.Ref<Option.Option<string>>,
  notifier: Layer.Layer<Notifier>,
) => Layer.mergeAll(notifier, UpdatesTestLive, Layer.succeed(ActiveVisit, activeVisit));

const waitOccupancy = () =>
  Stream.concat(
    Stream.fromIterable([{ guest: true, at: 0 }]),
    Stream.fromEffect(
      Effect.sleep(Duration.millis(320_000)).pipe(
        Effect.map(() => ({ guest: false, at: 320_000 })),
      ),
    ),
  );

const leaveOccupancy = (leaveAt: number) =>
  Stream.concat(
    Stream.fromIterable([{ guest: true, at: 0 }]),
    Stream.fromEffect(
      Effect.sleep(Duration.millis(leaveAt)).pipe(
        Effect.map(() => ({ guest: false, at: leaveAt })),
      ),
    ),
  );

describe("reception", () => {
  it.effect(
    "sends wait, reminders, coming edit, and left edit",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const layers = receptionLayers(activeVisit, NotifierTestLive);

        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception({ settings, occupancy: waitOccupancy() }).pipe(
            Effect.forkDetach,
          );

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_000);
          let calls = yield* recorder.calls;
          assert.strictEqual(calls.filter((c) => c._tag === "sendWait").length, 1);

          yield* TestClock.adjust(300_000);
          calls = yield* recorder.calls;
          assert.strictEqual(calls.filter((c) => c._tag === "sendReminder").length, 5);

          yield* Effect.gen(function* () {
            const script = yield* UpdatesTestScript;
            yield* script.pushTap({ visitId: "visit-10000", from: "Owner" });
          });

          yield* TestClock.adjust(5_000);
          calls = yield* recorder.calls;
          assert.strictEqual(calls.filter((c) => c._tag === "sendReminder").length, 5);
          const coming = calls.find((c) => c._tag === "edit" && c.kind._tag === "Coming");
          assert(coming !== undefined);
          if (coming?._tag === "edit" && coming.kind._tag === "Coming") {
            assert.strictEqual(coming.kind.name, "Owner");
          }

          yield* TestClock.adjust(50_000);
          calls = yield* recorder.calls;
          const left = calls.find((c) => c._tag === "edit" && c.kind._tag === "GuestLeft");
          assert(left !== undefined);

          return fiber;
        }).pipe(Effect.provide(layers));

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "keeps occupancy when a telegram reminder fails once",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
        let failReminder = true;

        const flaky: NotifierService = {
          sendWait: (visit) =>
            Ref.update(calls, (items) => [...items, { _tag: "sendWait", visit } as const]).pipe(
              Effect.asVoid,
            ),
          sendReminder: (visit, reminderIndex, waitedSeconds) =>
            failReminder
              ? Effect.fail(
                  new TelegramError({
                    method: "editMessageText",
                    status: 500,
                    description: "Temporary error",
                  }),
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      failReminder = false;
                    }),
                  ),
                )
              : Ref.update(calls, (items) => [
                  ...items,
                  { _tag: "sendReminder", visit, reminderIndex, waitedSeconds } as const,
                ]).pipe(Effect.asVoid),
          edit: (visit, kind) =>
            Ref.update(calls, (items) => [...items, { _tag: "edit", visit, kind } as const]).pipe(
              Effect.asVoid,
            ),
        };

        const fiber = yield* Effect.gen(function* () {
          const fiber = yield* runReception({
            settings,
            occupancy: leaveOccupancy(250_000),
          }).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_000);
          yield* TestClock.adjust(60_000);
          yield* TestClock.adjust(60_000);

          let seen = yield* Ref.get(calls);
          assert(seen.some((c) => c._tag === "sendWait"));

          yield* TestClock.adjust(200_000);
          seen = yield* Ref.get(calls);
          const left = seen.find((c) => c._tag === "edit" && c.kind._tag === "GuestLeft");
          assert(left !== undefined);

          return fiber;
        }).pipe(Effect.provide(receptionLayers(activeVisit, Layer.succeed(Notifier, flaky))));

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
