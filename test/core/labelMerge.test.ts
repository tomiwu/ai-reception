import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  type HumanStoredLabel,
  HumanStoredLabelSchema,
  type LlmStoredLabel,
  LlmStoredLabelSchema,
  mergeZoneLabels,
} from "../../src/core/labelMerge.ts";

const llmGuest = (persons: number, at: number): LlmStoredLabel => ({
  zone: "guest",
  persons,
  confidence: 0.8,
  model: "test-model",
  reused: false,
  at,
});

const human = (
  overrides: Partial<HumanStoredLabel> & Pick<HumanStoredLabel, "source" | "at" | "persons">,
): HumanStoredLabel => ({
  frameId: "1000",
  zone: "guest",
  verdict: "wrong",
  by: "owner",
  channel: "telegram",
  ...overrides,
});

describe("mergeZoneLabels", () => {
  it("uses llm when there is no human label", () => {
    const merged = mergeZoneLabels([llmGuest(2, 1_000)], []);
    expect(merged).toEqual([
      {
        zone: "guest",
        persons: 2,
        confidence: 0.8,
        model: "test-model",
        reused: false,
        at: 1_000,
        labelSource: "llm",
      },
    ]);
  });

  it("human_explicit overrides llm and human_implicit", () => {
    const merged = mergeZoneLabels(
      [llmGuest(2, 1_000)],
      [
        human({ source: "human_implicit", persons: 1, at: 2_000 }),
        human({ source: "human_explicit", persons: 0, at: 1_500 }),
      ],
    );
    expect(merged[0]?.labelSource).toBe("human_explicit");
    expect(merged[0]?.persons).toBe(0);
  });

  it("picks the newest label inside one human source", () => {
    const merged = mergeZoneLabels(
      [llmGuest(2, 1_000)],
      [
        human({ source: "human_explicit", persons: 1, at: 2_000, verdict: "correct" }),
        human({ source: "human_explicit", persons: 0, at: 3_000, verdict: "wrong" }),
      ],
    );
    expect(merged[0]?.persons).toBe(0);
    expect(merged[0]?.at).toBe(3_000);
  });

  it("keeps a local label separate from an llm label", () => {
    const merged = mergeZoneLabels(
      [
        {
          zone: "guest",
          persons: 1,
          confidence: 0.9,
          model: "local-test",
          reused: false,
          at: 1_000,
          source: "local",
        },
      ],
      [],
    );
    expect(merged[0]?.labelSource).toBe("local");
    expect(merged[0]?.model).toBe("local-test");
  });

  it("keeps person_filter source separate from llm", () => {
    const merged = mergeZoneLabels(
      [
        {
          zone: "guest",
          persons: 0,
          confidence: 1,
          model: "yolox-nano-onnx",
          reused: false,
          at: 1_000,
          source: "person_filter",
        },
      ],
      [],
    );
    expect(merged[0]?.labelSource).toBe("person_filter");
  });

  it("loads llm labels without a prompt version id", () => {
    const old = Schema.decodeUnknownSync(LlmStoredLabelSchema)({
      zone: "guest",
      persons: 1,
      confidence: 0.8,
      model: "gemini-3.5-flash-lite",
      reused: false,
      at: 1_000,
    });
    const merged = mergeZoneLabels([old], []);
    expect(merged[0]?.persons).toBe(1);
  });

  it("treats old human labels without source as human_explicit", () => {
    const oldLine = Schema.decodeUnknownSync(HumanStoredLabelSchema)({
      frameId: "1000",
      zone: "guest",
      verdict: "wrong",
      persons: 0,
      by: "owner",
      channel: "telegram",
      at: 3_000,
    });
    const merged = mergeZoneLabels(
      [llmGuest(2, 1_000)],
      [oldLine, human({ source: "human_implicit", persons: 1, at: 2_000 })],
    );
    expect(merged[0]?.labelSource).toBe("human_explicit");
    expect(merged[0]?.persons).toBe(0);
  });

  it("human_implicit overrides llm only", () => {
    const merged = mergeZoneLabels(
      [llmGuest(2, 1_000)],
      [human({ source: "human_implicit", persons: 1, at: 2_000 })],
    );
    expect(merged[0]?.labelSource).toBe("human_implicit");
    expect(merged[0]?.persons).toBe(1);
  });
});
