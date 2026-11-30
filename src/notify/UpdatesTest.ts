import { Context, Effect, Layer, Queue, Ref, Stream } from "effect";
import type { TelegramUpdate } from "./TelegramClient.js";
import { Updates, type ButtonTap, type UpdatesService } from "./Updates.js";

export type UpdatesScriptEntry = ReadonlyArray<TelegramUpdate>;

export class UpdatesTestScript extends Context.Service<
  UpdatesTestScript,
  {
    readonly set: (entries: ReadonlyArray<UpdatesScriptEntry>) => Effect.Effect<void>;
    readonly nextGetUpdates: Effect.Effect<ReadonlyArray<TelegramUpdate>>;
    readonly pushTap: (tap: ButtonTap) => Effect.Effect<void>;
  }
>()("UpdatesTestScript") {}

export const UpdatesTestLive: Layer.Layer<Updates | UpdatesTestScript> = Layer.effectContext(
  Effect.gen(function* () {
    const script = yield* Ref.make<ReadonlyArray<UpdatesScriptEntry>>([]);
    const scriptIndex = yield* Ref.make(0);
    const out = yield* Queue.unbounded<ButtonTap>();

    const updatesService: UpdatesService = {
      taps: Stream.fromQueue(out),
      run: Effect.never,
    };

    const testScript = {
      set: (entries: ReadonlyArray<UpdatesScriptEntry>) =>
        Effect.gen(function* () {
          yield* Ref.set(script, entries);
          yield* Ref.set(scriptIndex, 0);
        }),
      nextGetUpdates: Effect.gen(function* () {
        const entries = yield* Ref.get(script);
        const index = yield* Ref.get(scriptIndex);
        const entry = entries[index];
        if (entry !== undefined) {
          yield* Ref.set(scriptIndex, index + 1);
          return entry;
        }
        return [];
      }),
      pushTap: (tap: ButtonTap) => Queue.offer(out, tap),
    };

    return Context.make(Updates, updatesService).pipe(Context.add(UpdatesTestScript, testScript));
  }),
);
