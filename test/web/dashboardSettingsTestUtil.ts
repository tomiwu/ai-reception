import { Redacted } from "effect";
import type { Settings } from "../../src/config/Config.ts";
import type { OperatorSettingsPayload } from "../../src/core/operatorSettings.ts";
import type { OperatorSettingsView } from "../../src/config/LiveOperatorSettings.ts";

export const baseSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
  waitSeconds: 10,
  visitGoneSeconds: 180,
  visitReopenCooldownSeconds: 120,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "error",
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  cropMaxSide: 512,
  geminiApiKey: Redacted.make("example-gemini-key"),
  geminiModel: "gemini-flash-lite-latest",
  geminiBaseUrl: new URL("https://generativelanguage.googleapis.com/"),
  llmTimeoutSeconds: 15,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  personFilter: "off",
  labelStore: "off",
};

export const payloadFromSnapshot = (live: OperatorSettingsView): OperatorSettingsPayload => ({
  liveAlertEvaluator: live.liveAlertEvaluator,
  flashLitePrompt: live.flashLitePrompt,
  decision1Questions: live.decision1Questions,
  thresholds: live.thresholds,
});
