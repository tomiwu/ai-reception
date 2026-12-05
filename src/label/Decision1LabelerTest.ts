import { Context, Effect, Layer, Ref } from "effect";
import type { PersonBox } from "../core/personFilter.ts";
import { Decision1Labeler, type Decision1Result } from "./gemini/Decision1Labeler.ts";

export type Decision1ScriptEntry = Decision1Result;

export class Decision1LabelerTestRecorder extends Context.Service<
  Decision1LabelerTestRecorder,
  {
    readonly callCount: Effect.Effect<number>;
    readonly frames: Effect.Effect<ReadonlyArray<Uint8Array>>;
  }
>()("Decision1LabelerTestRecorder") {}

export const Decision1LabelerTest = (script: ReadonlyArray<Decision1ScriptEntry>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const index = yield* Ref.make(0);
      const frames = yield* Ref.make<ReadonlyArray<Uint8Array>>([]);

      const evaluate = (
        frameJpeg: Uint8Array,
        _personBoxes: ReadonlyArray<PersonBox> | undefined,
      ) =>
        Effect.gen(function* () {
          yield* Ref.update(frames, (items) => [...items, frameJpeg]);
          const position = yield* Ref.getAndUpdate(index, (value) => value + 1);
          const entry = script[position];
          if (entry === undefined) {
            return { ok: false, reason: "script_ended" } as const;
          }
          return entry;
        });

      const labelBlurredImage = () =>
        Effect.succeed({ ok: false, reason: "not_implemented" } as const);
      const labelFromFrame = () =>
        Effect.succeed({ ok: false, reason: "not_implemented" } as const);

      return Context.make(Decision1Labeler, { evaluate, labelBlurredImage, labelFromFrame }).pipe(
        Context.add(Decision1LabelerTestRecorder, {
          callCount: Ref.get(index),
          frames: Ref.get(frames),
        }),
      );
    }),
  );
