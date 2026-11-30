import { Console, Effect } from "effect";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { runEntry } from "../entry.ts";
import type { HumanStoredLabel, LlmStoredLabel } from "../core/labelMerge.ts";
import { SettingsConfig } from "../config/Config.ts";
import { LabelStoreWriteError, type LabelStoreFrameRecord } from "./LabelStore.ts";

const parseJsonl = <T>(text: string): ReadonlyArray<T> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);

const readJsonlFile = (path: string): Effect.Effect<ReadonlyArray<unknown>, LabelStoreWriteError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const text = await readFile(path, "utf8");
        return parseJsonl(text);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return [];
        }
        throw error;
      }
    },
    catch: (error) =>
      new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) }),
  });

const dirSize = (root: string): Effect.Effect<number, LabelStoreWriteError> =>
  Effect.tryPromise({
    try: async () => {
      let total = 0;
      const walk = async (current: string) => {
        const entries = await readdir(current, { withFileTypes: true });
        for (const entry of entries) {
          const path = join(current, entry.name);
          if (entry.isDirectory()) {
            await walk(path);
          } else if (entry.isFile()) {
            const info = await stat(path);
            total += info.size;
          }
        }
      };
      try {
        await walk(root);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return 0;
        }
        throw error;
      }
      return total;
    },
    catch: (error) =>
      new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) }),
  });

const personsBucket = (count: number): string => (count >= 2 ? "2+" : String(count));

export const printLabelStats = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const dataDir = settings.dataDir ?? "./data";
  const entries = yield* Effect.tryPromise({
    try: () => readdir(dataDir, { withFileTypes: true }),
    catch: () => [] as Array<{ name: string; isDirectory: () => boolean }>,
  });

  let totalBytes = 0;
  const lines: Array<string> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const day = entry.name;
    const folder = join(dataDir, day);
    const labels = (yield* readJsonlFile(
      join(folder, "labels.jsonl"),
    )) as ReadonlyArray<LabelStoreFrameRecord>;
    const human = (yield* readJsonlFile(
      join(folder, "human.jsonl"),
    )) as ReadonlyArray<HumanStoredLabel>;

    const counts = new Map<string, number>();
    for (const row of labels) {
      for (const label of row.labels as ReadonlyArray<LlmStoredLabel>) {
        const key = `${label.zone}:persons=${personsBucket(label.persons)}:reused=${label.reused}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }

    let correct = 0;
    let wrong = 0;
    for (const label of human) {
      if (label.verdict === "correct") {
        correct += 1;
      } else {
        wrong += 1;
      }
    }

    const dayBytes = yield* dirSize(folder);
    totalBytes += dayBytes;

    lines.push(`day ${day}`);
    lines.push(`  frames ${labels.length}`);
    lines.push(`  human correct ${correct} wrong ${wrong}`);
    lines.push(`  size_bytes ${dayBytes}`);
    for (const [key, count] of [...counts.entries()].sort()) {
      lines.push(`  label ${key} count ${count}`);
    }
  }
  lines.push(`total_size_bytes ${totalBytes}`);
  yield* Console.log(lines.join("\n"));
}).pipe(
  Effect.catchTag("LabelStoreWriteError", (error) =>
    Effect.gen(function* () {
      yield* Console.error(`label stats failed: ${error.reason}`);
    }),
  ),
);

runEntry(printLabelStats);
