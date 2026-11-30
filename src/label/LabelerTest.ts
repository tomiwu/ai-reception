import { Context, Effect, Layer, Ref } from "effect";
import type { ZoneCrop } from "../frames/ImageOps.js";
import { Labeler, type LabelerError, type ZoneLabel } from "./Labeler.js";

export type LabelScriptEntry = ReadonlyArray<ZoneLabel> | LabelerError;

const isError = (entry: LabelScriptEntry): entry is LabelerError => "_tag" in entry;

export class LabelerTestRecorder extends Context.Service<
  LabelerTestRecorder,
  {
    readonly callCount: Effect.Effect<number>;
    readonly crops: Effect.Effect<ReadonlyArray<ReadonlyArray<ZoneCrop>>>;
    readonly clear: Effect.Effect<void>;
  }
>()("LabelerTestRecorder") {}

export const LabelerTest = (script: ReadonlyArray<LabelScriptEntry>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const index = yield* Ref.make(0);
      const calls = yield* Ref.make<ReadonlyArray<ReadonlyArray<ZoneCrop>>>([]);

      const label = (
        crops: ReadonlyArray<ZoneCrop>,
      ): Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError> =>
        Effect.gen(function* () {
          yield* Ref.update(calls, (items) => [...items, crops]);
          const position = yield* Ref.getAndUpdate(index, (value) => value + 1);
          const entry = script[position];
          if (entry === undefined) {
            return yield* Effect.die("LabelerTest script ended");
          }
          if (isError(entry)) {
            return yield* Effect.fail(entry);
          }
          return entry;
        });

      return Context.make(Labeler, { label }).pipe(
        Context.add(LabelerTestRecorder, {
          callCount: Ref.get(calls).pipe(Effect.map((items) => items.length)),
          crops: Ref.get(calls),
          clear: Effect.gen(function* () {
            yield* Ref.set(index, 0);
            yield* Ref.set(calls, []);
          }),
        }),
      );
    }),
  );
