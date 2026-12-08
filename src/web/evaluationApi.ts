import { Clock, Effect, Layer, Option, Result, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../config/Config.ts";
import { EvaluationTruthSchema, EvaluatorMarkSchema } from "../core/evaluationRating.ts";
import type { EvaluationRecord } from "../core/evaluationRecord.ts";
import { buildEvaluationScoreboard } from "../core/evaluationScoreboard.ts";
import {
  applyEvaluationFilters,
  decision1Triplet,
  evaluatorMarksForSave,
  flashLiteTriplet,
  hasDisagreement,
  sortEvaluationRows,
  yoloxTriplet,
} from "../core/evaluationView.ts";
import { buildEvaluationTestSet } from "../core/evaluationTestSet.ts";
import { ReplayRunRequestSchema } from "../core/evaluationReplay.ts";
import { EvaluationReplay } from "../label/EvaluationReplay.ts";
import { EvaluationRatingsStore } from "../label/EvaluationRatingsStore.ts";
import { findEvaluationRecord, readEvaluationRecords } from "../label/EvaluationStore.ts";
import { FaceBlur } from "../label/FaceBlur.ts";
import { LabelStore } from "../label/LabelStore.ts";

const EvaluationPostSchema = Schema.Struct({
  truth: EvaluationTruthSchema,
  evaluators: Schema.optional(
    Schema.Struct({
      yolox: Schema.optionalKey(EvaluatorMarkSchema),
      flash_lite: Schema.optionalKey(EvaluatorMarkSchema),
      decision1: Schema.optionalKey(EvaluatorMarkSchema),
    }),
  ),
  by: Schema.String.pipe(Schema.optional),
});

const status = (code: number) => HttpServerResponse.empty({ status: code });

const parseQuery = (url: URL): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    out[key] = value;
  }
  return out;
};

const dayFromInput = (value: string | undefined): string | undefined => {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
};

const msFromDayInput = (value: string | undefined, end: boolean): number | undefined => {
  const day = dayFromInput(value);
  if (day === undefined) {
    return undefined;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return undefined;
  }
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return end ? base + 86_400_000 - 1 : base;
};

const evaluatorView = (record: EvaluationRecord) => ({
  yolox: {
    ...yoloxTriplet(record.yolox),
    error: record.yolox.status === "error" ? record.yolox.reason : undefined,
    alertCandidate: record.yolox.status === "ok" ? record.yolox.alertCandidate : undefined,
  },
  flashLite: {
    ...flashLiteTriplet(record.flashLite),
    error: record.flashLite.status === "error" ? record.flashLite.reason : undefined,
    zones: record.flashLite.status === "ok" ? record.flashLite.zones : undefined,
  },
  decision1: {
    ...decision1Triplet(record.decision1),
    error: record.decision1.status === "error" ? record.decision1.reason : undefined,
    answers: record.decision1.status === "ok" ? record.decision1.answers : undefined,
  },
});

const listFrames = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const ratingsStore = yield* EvaluationRatingsStore;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, "http://127.0.0.1");
  const query = parseQuery(url);
  const fromDay = dayFromInput(query.from);
  const toDay = dayFromInput(query.to);
  const dataDir = settings.dataDir ?? "./data";
  const rows = yield* readEvaluationRecords(dataDir, fromDay, toDay);
  const ratings = yield* ratingsStore.byFrameId();
  const fromAt = msFromDayInput(query.from, false);
  const toAt = msFromDayInput(query.to, true);
  const filtered = applyEvaluationFilters(rows, ratings, {
    ...(fromAt === undefined ? {} : { fromAt }),
    ...(toAt === undefined ? {} : { toAt }),
    ...(query.disagreement === "1" ? { disagreementOnly: true } : {}),
    ...(query.rated === "1" ? { rated: true } : {}),
    ...(query.unrated === "1" ? { unrated: true } : {}),
  });
  const sorted = sortEvaluationRows(filtered, ratings);
  return sorted.map((row) => {
    const rating = ratings.get(row.frameId);
    return {
      frameId: row.frameId,
      at: row.at,
      trigger: row.trigger,
      disagreement: hasDisagreement(row, rating),
      rated: rating !== undefined,
      evaluators: evaluatorView(row),
      rating,
    };
  });
});

const evaluationListHandler = listFrames.pipe(
  Effect.flatMap((body) => HttpServerResponse.json(body)),
);

const photoHandler = Effect.gen(function* () {
  const { frameId } = yield* HttpRouter.params;
  if (frameId === undefined) {
    return status(404);
  }
  const labelStore = yield* LabelStore;
  const faceBlur = yield* FaceBlur;
  const jpeg = yield* labelStore.readFrameJpeg(frameId);
  if (jpeg === undefined) {
    return HttpServerResponse.text("no photo", { status: 404 });
  }
  const blurred = yield* faceBlur
    .llmFrameJpeg({ frameJpeg: jpeg, personBoxes: undefined })
    .pipe(Effect.option);
  if (Option.isNone(blurred)) {
    return HttpServerResponse.text("no photo", { status: 404 });
  }
  return HttpServerResponse.uint8Array(blurred.value, {
    headers: { "content-type": "image/jpeg", "cache-control": "no-store" },
  });
});

const ratingHandler = Effect.gen(function* () {
  const { frameId } = yield* HttpRouter.params;
  if (frameId === undefined) {
    return status(400);
  }
  const body = yield* HttpServerRequest.schemaBodyJson(EvaluationPostSchema).pipe(Effect.option);
  if (Option.isNone(body)) {
    return status(400);
  }
  const settings = yield* SettingsConfig;
  const ratingsStore = yield* EvaluationRatingsStore;
  const dataDir = settings.dataDir ?? "./data";
  const record = yield* findEvaluationRecord(dataDir, frameId).pipe(
    Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed(undefined)),
  );
  if (record === undefined) {
    return status(404);
  }
  const now = yield* Clock.currentTimeMillis;
  const rating = {
    frameId,
    at: now,
    truth: body.value.truth,
    evaluators: evaluatorMarksForSave(record, body.value.truth, body.value.evaluators),
    channel: "dashboard" as const,
    by: body.value.by ?? "lan",
    source: "human_explicit" as const,
  };
  yield* ratingsStore.save(rating);
  return yield* HttpServerResponse.json({ ok: true, rating });
});

const testSetHandler = Effect.gen(function* () {
  const ratingsStore = yield* EvaluationRatingsStore;
  const ratings = yield* ratingsStore.byFrameId();
  const testSet = buildEvaluationTestSet(ratings);
  return { frameCount: testSet.frameIds.length, frameIds: testSet.frameIds };
}).pipe(Effect.flatMap((body) => HttpServerResponse.json(body)));

const replayComparisonHandler = Effect.gen(function* () {
  const replay = yield* EvaluationReplay;
  const comparison = yield* replay.latestComparison();
  if (comparison === undefined) {
    return status(404);
  }
  return yield* HttpServerResponse.json(comparison);
}).pipe(
  Effect.catchTag("EvaluationReplayError", () =>
    Effect.succeed(HttpServerResponse.text("replay read failed", { status: 500 })),
  ),
);

const replayRunHandler = Effect.gen(function* () {
  const body = yield* HttpServerRequest.schemaBodyJson(ReplayRunRequestSchema).pipe(Effect.option);
  if (Option.isNone(body)) {
    return status(400);
  }
  const replay = yield* EvaluationReplay;
  const result = yield* Effect.result(replay.run(body.value));
  if (Result.isFailure(result)) {
    const failure = result.failure;
    if (failure._tag === "EvaluationReplayError") {
      return yield* HttpServerResponse.json({ error: failure.reason }, { status: 400 });
    }
    return status(500);
  }
  return yield* HttpServerResponse.json(result.success);
});

const scoreboardHandler = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const ratingsStore = yield* EvaluationRatingsStore;
  const now = yield* Clock.currentTimeMillis;
  const dataDir = settings.dataDir ?? "./data";
  const rows = yield* readEvaluationRecords(dataDir).pipe(
    Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed([])),
  );
  const ratings = yield* ratingsStore.byFrameId();
  return buildEvaluationScoreboard(rows, ratings, now);
}).pipe(Effect.flatMap((body) => HttpServerResponse.json(body)));

export const EvaluationRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/api/evaluation/frames", evaluationListHandler),
  HttpRouter.add("GET", "/api/evaluation/frames/:frameId/photo.jpg", photoHandler),
  HttpRouter.add("POST", "/api/evaluation/frames/:frameId/rating", ratingHandler),
  HttpRouter.add("GET", "/api/evaluation/scoreboard", scoreboardHandler),
  HttpRouter.add("GET", "/api/evaluation/test-set", testSetHandler),
  HttpRouter.add("GET", "/api/evaluation/replay/comparison", replayComparisonHandler),
  HttpRouter.add("POST", "/api/evaluation/replay/run", replayRunHandler),
);
