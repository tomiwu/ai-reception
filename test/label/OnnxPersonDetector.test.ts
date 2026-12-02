import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { makeOnnxPersonDetector } from "../../src/label/OnnxPersonDetector.ts";
import { PersonDetector } from "../../src/label/PersonDetector.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const settings = (overrides: Partial<Settings>): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  ...overrides,
});

const detectError = (overrides: Partial<Settings>) =>
  Effect.gen(function* () {
    const detector = yield* PersonDetector;
    expect(detector.modelName).toBe("yolox-nano-onnx");
    return yield* detector.detect(tinyJpeg).pipe(Effect.flip);
  }).pipe(
    Effect.provide(
      makeOnnxPersonDetector().pipe(
        Layer.provide(Layer.succeed(SettingsConfig, settings(overrides))),
      ),
    ),
  );

describe("OnnxPersonDetector", () => {
  it.effect("fails when the filter is off", () =>
    Effect.gen(function* () {
      const error = yield* detectError({ personFilter: "off" });
      expect(error.reason).toBe("person_filter_off");
    }),
  );

  it.effect("fails when the model path is not set", () =>
    Effect.gen(function* () {
      const error = yield* detectError({ personFilter: "on" });
      expect(error.reason).toBe("person_model_path_missing");
    }),
  );

  it.effect("fails when the model file is missing", () =>
    Effect.gen(function* () {
      const error = yield* detectError({
        personFilter: "on",
        personModelPath: join(tmpdir(), `missing-model-${process.pid}.onnx`),
      });
      expect(error._tag).toBe("PersonDetectorError");
    }),
  );
});
