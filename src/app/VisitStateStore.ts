import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { VisitState } from "../core/visit.ts";
import {
  type LoadedVisitState,
  type PersistedTelegramMessage,
  parseVisitStateFile,
  visitStateFileText,
} from "../core/visitPersist.ts";

type VisitStateStoreApi = {
  // Reads the saved state once at start. Missing or bad file: one warning and undefined.
  readonly load: () => Effect.Effect<LoadedVisitState | undefined>;
  readonly saveState: (state: VisitState) => Effect.Effect<void>;
  // The Telegram messages of the open visit. The next `saveState` writes them.
  readonly setTelegramMessages: (
    messages: ReadonlyArray<PersistedTelegramMessage>,
  ) => Effect.Effect<void>;
  readonly telegramMessages: () => Effect.Effect<ReadonlyArray<PersistedTelegramMessage>>;
};

export class VisitStateStore extends Context.Service<VisitStateStore, VisitStateStoreApi>()(
  "VisitStateStore",
) {}

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const loadFailed = (reason: string) =>
  Effect.logWarning({ event: "visit_state_load_failed", reason }).pipe(Effect.as(undefined));

// Writes a temporary file and renames it. Thus a crash never leaves half a file.
const writeAtomic = (path: string, text: string) =>
  Effect.tryPromise(async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, text, "utf8");
    await rename(`${path}.tmp`, path);
  });

export const makeVisitStateStore = (path: string): Effect.Effect<VisitStateStoreApi> =>
  Effect.gen(function* () {
    const messagesRef = yield* Ref.make<ReadonlyArray<PersistedTelegramMessage>>([]);
    const lastWritten = yield* Ref.make<string | undefined>(undefined);

    const load = () =>
      Effect.tryPromise({
        try: () => readFile(path, "utf8"),
        catch: (error) => (isMissingFile(error) ? "missing" : "unreadable"),
      }).pipe(
        Effect.flatMap((text) => {
          const loaded = parseVisitStateFile(text);
          return loaded === undefined
            ? loadFailed("invalid")
            : Ref.set(messagesRef, loaded.telegramMessages).pipe(Effect.as(loaded));
        }),
        Effect.catch(loadFailed),
      );

    const saveState = (state: VisitState) =>
      Effect.gen(function* () {
        const text = visitStateFileText(state, yield* Ref.get(messagesRef));
        if (text === (yield* Ref.get(lastWritten))) {
          return;
        }
        yield* writeAtomic(path, text).pipe(
          Effect.andThen(Ref.set(lastWritten, text)),
          Effect.catch(() => Effect.logWarning({ event: "visit_state_write_failed" })),
        );
      });

    return {
      load,
      saveState,
      setTelegramMessages: (messages) => Ref.set(messagesRef, messages),
      telegramMessages: () => Ref.get(messagesRef),
    };
  });

export const VisitStateStoreLive: Layer.Layer<VisitStateStore, never, SettingsConfig> =
  Layer.effect(
    VisitStateStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      return yield* makeVisitStateStore(join(settings.dataDir ?? "./data", "visit-state.json"));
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
