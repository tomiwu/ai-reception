import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { runVisitMachine } from "../../src/app/VisitMachine.ts";
import { visitPersistenceTestLayers } from "../helpers/visitTestLayers.ts";
import { PERSON_FILTER_EMPTY_CONFIDENCE } from "../../src/core/staffOccupancy.ts";
import type { Command } from "../../src/core/visit.ts";

type Source = "llm" | "person_filter";

// One frame every 2 s. The guest is always in the guest zone.
// [staff persons, label source, staff box from the detector at the staff threshold]
type FrameRow = readonly [number, Source, boolean];

const receptionLayer = ReceptionStateServiceLive({
  occupancy: { occupiedFrames: 2, emptyFrames: 2, minConfidence: 0.5 },
  staff: { minConfidence: 0.5 },
  hasStaffZone: true,
});

const label = (zone: "guest" | "staff", persons: number, at: number, source: Source) => ({
  zone,
  persons,
  confidence: source === "person_filter" && persons < 1 ? PERSON_FILTER_EMPTY_CONFIDENCE : 0.95,
  model: source === "llm" ? "gemini-test" : "detector-test",
  at,
  source,
});

const replayVisitCommands = (rows: ReadonlyArray<FrameRow>) =>
  Effect.gen(function* () {
    const reception = yield* ReceptionStateService;
    const commandQueue = yield* Queue.bounded<Command>(16);
    const machine = yield* Effect.forkDetach(
      runVisitMachine(
        {
          settings: {
            waitMs: 10_000,
            visitGoneMs: 15_000,
            reopenCooldownMs: 120_000,
            reminderMs: 60_000,
            maxReminders: 5,
          },
          occupancy: reception.occupancy,
          acknowledges: Stream.empty,
          dismisses: Stream.empty,
          camera: Stream.never,
        },
        commandQueue,
      ).pipe(Effect.provide(visitPersistenceTestLayers)),
    );
    yield* Effect.yieldNow;
    for (const [index, [staff, source, staffBoxPresent]] of rows.entries()) {
      const at = index * 2000;
      // The visit machine checks the wait time on the clock. Keep the clock at the frame time.
      yield* TestClock.setTime(at);
      yield* reception.observe([label("guest", 1, at, source), label("staff", staff, at, source)], {
        staffBoxPresent,
      });
      yield* Effect.yieldNow;
    }
    yield* TestClock.adjust(20_000);
    yield* Effect.yieldNow;
    const commands = yield* Queue.clear(commandQueue);
    yield* Fiber.interrupt(machine);
    return commands.map((command) => command._tag);
  }).pipe(Effect.provide(Layer.fresh(receptionLayer)));

const llmStaff: FrameRow = [1, "llm", false];
const llmEmpty: FrameRow = [0, "llm", false];
const filterStaff: FrameRow = [1, "person_filter", true];
const filterMiss: FrameRow = [0, "person_filter", false];

const cases: ReadonlyArray<{
  readonly name: string;
  readonly rows: ReadonlyArray<FrameRow>;
  readonly commands: ReadonlyArray<Command["_tag"]>;
}> = [
  {
    // Gemini keeps staff=1. The detector misses the seated receptionist on most frames.
    name: "14:52:31 sequence produces no alert",
    rows: [
      [1, "llm", true],
      filterStaff,
      filterMiss,
      filterMiss,
      llmStaff,
      filterMiss,
      filterMiss,
      llmStaff,
      filterMiss,
    ],
    commands: [],
  },
  {
    // The same fault. On one frame there is no staff box even at a low threshold.
    name: "14:53:21 sequence produces no alert",
    rows: [
      [1, "llm", true],
      [1, "llm", true],
      filterMiss,
      filterMiss,
      filterMiss,
      llmStaff,
      filterMiss,
      filterMiss,
      llmStaff,
    ],
    commands: [],
  },
  {
    // The detector never finds the receptionist. Only Gemini sees staff, between misses.
    name: "a receptionist that only Gemini sees produces no alert",
    rows: [
      llmStaff,
      filterMiss,
      filterMiss,
      llmStaff,
      filterMiss,
      filterMiss,
      llmStaff,
      filterMiss,
    ],
    commands: [],
  },
  {
    // Last Gemini staff=1, then only person_filter misses for 60 s. The old 45 s staff memory
    // ended 53 s after that sighting and the wait started.
    name: "17:21:25 sequence produces no alert",
    rows: [[1, "llm", true], filterStaff, ...Array.from({ length: 30 }, () => filterMiss)],
    commands: [],
  },
  {
    // Empty chair: Gemini and the detector agree that staff=0.
    name: "14:49:51 empty-chair sequence still alerts",
    rows: [llmEmpty, filterMiss, llmEmpty, filterMiss, filterMiss, filterMiss, filterMiss],
    commands: ["SendWaitMessage"],
  },
];

describe("staff sticky replay", () => {
  for (const { name, rows, commands } of cases) {
    it.effect(name, () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* replayVisitCommands(rows), commands);
      }),
    );
  }
});
