import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decodeVisitState,
  decodeVisitStateEffect,
  encodeVisitState,
  type PersistedTelegramMessage,
} from "../core/visitPersist.ts";
import type { VisitState } from "../core/visit.ts";

export type LoadedVisitState = {
  readonly state: VisitState;
  readonly telegramMessages: ReadonlyArray<PersistedTelegramMessage>;
};

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const writeJsonAtomic = (path: string, value: unknown): Effect.Effect<void> =>
  Effect.tryPromise({
    try: async () => {
      const temp = `${path}.tmp`;
      await writeFile(temp, `${JSON.stringify(value)}\n`, "utf8");
      await rename(temp, path);
    },
    catch: () => new Error("visit_state_write_failed"),
  }).pipe(Effect.ignore);

export class VisitStateStore extends Context.Service<
  VisitStateStore,
  {
    readonly load: () => Effect.Effect<LoadedVisitState | undefined>;
    readonly saveState: (state: VisitState) => Effect.Effect<void>;
    readonly setTelegramMessages: (
      messages: ReadonlyArray<PersistedTelegramMessage>,
    ) => Effect.Effect<void>;
    readonly telegramMessages: () => Effect.Effect<ReadonlyArray<PersistedTelegramMessage>>;
  }
>()("VisitStateStore") {}

export const VisitStateStoreLive: Layer.Layer<VisitStateStore, never, SettingsConfig> =
  Layer.effect(
    VisitStateStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const path = join(dataDir, "visit-state.json");
      const messagesRef = yield* Ref.make<ReadonlyArray<PersistedTelegramMessage>>([]);

      const load = (): Effect.Effect<LoadedVisitState | undefined> =>
        Effect.gen(function* () {
          const text = yield* Effect.tryPromise({
            try: () => readFile(path, "utf8"),
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              isMissingFile(error) ? Effect.succeed(undefined) : Effect.die(error),
            ),
          );
          if (text === undefined) {
            return undefined;
          }
          const json: unknown = yield* Effect.try({
            try: () => JSON.parse(text) as unknown,
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (json === undefined) {
            yield* Effect.logWarning({ event: "visit_state_load_failed", reason: "invalid_json" });
            return undefined;
          }
          const decoded = yield* decodeVisitStateEffect(json).pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                yield* Effect.logWarning({
                  event: "visit_state_load_failed",
                  reason: "schema",
                });
                return undefined;
              }),
            ),
          );
          if (decoded === undefined) {
            return undefined;
          }
          const state = decodeVisitState(decoded);
          if (state === undefined) {
            yield* Effect.logWarning({ event: "visit_state_load_failed", reason: "state" });
            return undefined;
          }
          const telegramMessages = decoded.telegramMessages ?? [];
          yield* Ref.set(messagesRef, telegramMessages);
          return { state, telegramMessages };
        });

      const saveState = (state: VisitState): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () => mkdir(dataDir, { recursive: true }),
            catch: () => new Error("visit_state_mkdir_failed"),
          }).pipe(Effect.ignore);
          const telegramMessages = yield* Ref.get(messagesRef);
          const payload = encodeVisitState(state, telegramMessages);
          yield* writeJsonAtomic(path, payload);
        });

      const setTelegramMessages = (messages: ReadonlyArray<PersistedTelegramMessage>) =>
        Ref.set(messagesRef, messages);

      const telegramMessages = () => Ref.get(messagesRef);

      return { load, saveState, setTelegramMessages, telegramMessages };
    }),
  );

export const VisitStateStoreMemory: Layer.Layer<VisitStateStore> = Layer.effect(
  VisitStateStore,
  Effect.gen(function* () {
    const messagesRef = yield* Ref.make<ReadonlyArray<PersistedTelegramMessage>>([]);
    return {
      load: () => Effect.succeed(undefined),
      saveState: () => Effect.void,
      setTelegramMessages: (messages) => Ref.set(messagesRef, messages),
      telegramMessages: () => Ref.get(messagesRef),
    };
  }),
);
