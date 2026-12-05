import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { runVisitMachine } from "../../src/app/VisitMachine.ts";
import type { Command, VisitSettings } from "../../src/core/visit.ts";
import { PERSON_FILTER_EMPTY_CONFIDENCE } from "../../src/core/staffOccupancy.ts";
import type { Zone } from "../../src/core/zones.ts";

const visitSettings: VisitSettings = {
  waitMs: 10_000,
  emptyMs: 15_000,
  reminderMs: 60_000,
  maxReminders: 5,
};

type FrameRow = {
  readonly at: number;
  readonly guestPersons: number;
  readonly guestSource?: "llm" | "person_filter";
  readonly staffPersons: number;
  readonly staffSource: "llm" | "person_filter";
  readonly staffBoxPresent: boolean;
  readonly reused?: boolean;
};

const receptionLayer = ReceptionStateServiceLive({
  occupancy: { occupiedFrames: 2, emptyFrames: 2, minConfidence: 0.5 },
  staff: {
    minConfidence: 0.5,
    occupiedFrames: 2,
    staffEmptyFrames: 4,
    staffMemoryMs: 45_000,
  },
  hasStaffZone: true,
});

const label = (
  zone: Zone,
  persons: number,
  at: number,
  source: "llm" | "person_filter",
  confidence?: number,
) => ({
  zone,
  persons,
  confidence:
    confidence ??
    (source === "person_filter" && persons < 1 ? PERSON_FILTER_EMPTY_CONFIDENCE : 0.95),
  model: source === "llm" ? "gemini-test" : "detector-test",
  at,
  source,
});

const observeRow = (service: ReceptionStateService["Service"], row: FrameRow) =>
  service.observe(
    [
      {
        ...label("guest", row.guestPersons, row.at, row.guestSource ?? "person_filter"),
        ...(row.reused === true ? { reused: true } : {}),
      },
      {
        ...label("staff", row.staffPersons, row.at, row.staffSource),
        ...(row.reused === true ? { reused: true } : {}),
      },
    ],
    { staffBoxPresent: row.staffBoxPresent },
  );

// Synthetic replay of the seated receptionist false alert: Gemini keeps staff=1 while the detector misses.
const falseAlert145231: ReadonlyArray<FrameRow> = [
  {
    at: 0,
    guestPersons: 1,
    guestSource: "llm",
    staffPersons: 1,
    staffSource: "llm",
    staffBoxPresent: true,
  },
  { at: 2000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: true },
  {
    at: 4000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 6000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  { at: 8000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: false },
  {
    at: 10_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 12_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  { at: 14_000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: false },
  {
    at: 16_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
];

// Same failure mode with no staff box even at a low threshold on one frame.
const falseAlert145321: ReadonlyArray<FrameRow> = [
  { at: 0, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: true },
  { at: 2000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: true },
  {
    at: 4000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 6000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 8000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  { at: 10_000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: false },
  {
    at: 12_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 14_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  { at: 16_000, guestPersons: 1, staffPersons: 1, staffSource: "llm", staffBoxPresent: false },
];

// Empty chair: Gemini and the detector agree staff=0; the wait must still alert.
const trueAlert144951: ReadonlyArray<FrameRow> = [
  { at: 0, guestPersons: 1, staffPersons: 0, staffSource: "llm", staffBoxPresent: false },
  {
    at: 2000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  { at: 4000, guestPersons: 1, staffPersons: 0, staffSource: "llm", staffBoxPresent: false },
  {
    at: 6000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 8000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 10_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
  {
    at: 12_000,
    guestPersons: 1,
    staffPersons: 0,
    staffSource: "person_filter",
    staffBoxPresent: false,
  },
];

const replayVisitCommands = (rows: ReadonlyArray<FrameRow>) =>
  Effect.gen(function* () {
    const reception = yield* ReceptionStateService;
    const commandQueue = yield* Queue.bounded<Command>(16);
    const machine = yield* Effect.forkDetach(
      runVisitMachine(
        {
          settings: visitSettings,
          occupancy: reception.occupancy,
          acknowledges: Stream.empty,
          dismisses: Stream.empty,
          camera: Stream.never,
        },
        commandQueue,
      ),
    );
    yield* Effect.yieldNow;
    for (const row of rows) {
      yield* observeRow(reception, row);
      yield* Effect.yieldNow;
    }
    yield* TestClock.adjust(20_000);
    yield* Effect.yieldNow;
    const commands = yield* Effect.gen(function* () {
      const items: Command[] = [];
      while (true) {
        const next = yield* Queue.poll(commandQueue);
        if (next._tag === "None") {
          return items;
        }
        items.push(next.value);
      }
    });
    yield* Fiber.interrupt(machine);
    return commands;
  }).pipe(Effect.provide(Layer.fresh(receptionLayer)));

describe("staff sticky replay", () => {
  it.effect("14:52:31 sequence produces no alert", () =>
    Effect.gen(function* () {
      const commands = yield* replayVisitCommands(falseAlert145231);
      assert.deepStrictEqual(
        commands.map((command) => command._tag),
        [],
      );
    }),
  );

  it.effect("14:53:21 sequence produces no alert", () =>
    Effect.gen(function* () {
      const commands = yield* replayVisitCommands(falseAlert145321);
      assert.deepStrictEqual(
        commands.map((command) => command._tag),
        [],
      );
    }),
  );

  it.effect("14:49:51 empty-chair sequence still alerts", () =>
    Effect.gen(function* () {
      const commands = yield* replayVisitCommands(trueAlert144951);
      assert.deepStrictEqual(
        commands.map((command) => command._tag),
        ["SendWaitMessage"],
      );
    }),
  );
});
