import { Context, Effect, Layer, Ref } from "effect";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { LocalClassifier, type LocalClassifierError } from "./LocalClassifier.ts";
import type { ZoneLabel } from "./Labeler.ts";

export type LocalClassifierScriptEntry = ReadonlyArray<ZoneLabel> | LocalClassifierError;

const isError = (entry: LocalClassifierScriptEntry): entry is LocalClassifierError =>
  "_tag" in entry;

export class LocalClassifierTestRecorder extends Context.Service<
  LocalClassifierTestRecorder,
  { readonly callCount: Effect.Effect<number> }
>()("LocalClassifierTestRecorder") {}

export const LocalClassifierTest = (script: ReadonlyArray<LocalClassifierScriptEntry>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);

      const label = (_crops: ReadonlyArray<ZoneCrop>) =>
        Effect.flatMap(
          Ref.getAndUpdate(calls, (value) => value + 1),
          (position) => {
            const entry = script[position];
            if (entry === undefined) {
              return Effect.die("LocalClassifierTest script ended");
            }
            return isError(entry) ? Effect.fail(entry) : Effect.succeed(entry);
          },
        );

      return Context.make(LocalClassifier, { label, modelName: "local-test" }).pipe(
        Context.add(LocalClassifierTestRecorder, { callCount: Ref.get(calls) }),
      );
    }),
  );
