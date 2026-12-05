import { Layer } from "effect";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { EvaluationStoreLive } from "../../src/label/EvaluationStore.ts";
import {
  Decision1LabelerTest,
  type Decision1ScriptEntry,
} from "../../src/label/Decision1LabelerTest.ts";
import {
  ShadowEvaluation,
  ShadowEvaluationLive,
  type ShadowEvaluationInput,
} from "../../src/label/ShadowEvaluation.ts";
import { Labeler } from "../../src/label/Labeler.ts";
import { LlmUsageLive } from "../../src/label/LlmUsage.ts";
import { Effect } from "effect";

export const defaultDecision1Ok = (): Decision1ScriptEntry => ({
  ok: true,
  modelId: "gemini-decision-1",
  questionListVersionId: "qlist-test",
  answers: [
    { questionId: "waiting_guest", noul: 0.8, confidence: 0.9 },
    { questionId: "staff_present", noul: 0.2, confidence: 0.85 },
    { questionId: "passing_by", noul: 0.2, confidence: 0.7 },
    { questionId: "staff_on_phone", noul: 0.05, confidence: 0.6 },
  ],
  latencyMs: 12,
  inputTokens: 200,
  costUsdEstimate: 0.00002,
});

// Client API and dashboard tests do not need the evaluation jsonl store.
export const shadowEvaluationNoop = Layer.effect(
  ShadowEvaluation,
  Effect.gen(function* () {
    const labeler = yield* Labeler;
    return {
      runFlashLiteAndLog: (input: ShadowEvaluationInput) => labeler.label(input.crops),
    };
  }),
);

export const evaluationTestLayers = (
  settings: Settings,
  decision1Script: ReadonlyArray<Decision1ScriptEntry> = [defaultDecision1Ok()],
) => {
  const settingsLayer = Layer.succeed(SettingsConfig, settings);
  const storeLayer = EvaluationStoreLive.pipe(Layer.provide(settingsLayer));
  const decision1Layer = Decision1LabelerTest(decision1Script);
  return Layer.mergeAll(
    settingsLayer,
    LlmUsageLive,
    storeLayer,
    decision1Layer,
    ShadowEvaluationLive.pipe(
      Layer.provide(Layer.mergeAll(settingsLayer, storeLayer, decision1Layer, LlmUsageLive)),
    ),
  );
};
