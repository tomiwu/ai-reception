import { createHash } from "node:crypto";
import { GEMINI_INSTRUCTION } from "./GeminiLabeler.ts";

export const flashLitePromptVersionId = (instruction: string): string =>
  createHash("sha256").update(instruction).digest("hex").slice(0, 12);

export const KNOWN_FLASH_LITE_PROMPTS: ReadonlyMap<string, string> = new Map([
  [flashLitePromptVersionId(GEMINI_INSTRUCTION), GEMINI_INSTRUCTION],
]);

export const resolveFlashLitePrompt = (input: {
  readonly promptVersionId?: string;
  readonly draftPrompt?: string;
}): { readonly instruction: string; readonly promptVersionId: string } | string => {
  if (input.draftPrompt !== undefined) {
    return {
      instruction: input.draftPrompt,
      promptVersionId: flashLitePromptVersionId(input.draftPrompt),
    };
  }
  if (input.promptVersionId === undefined) {
    return "missing promptVersionId or draftPrompt";
  }
  const instruction = KNOWN_FLASH_LITE_PROMPTS.get(input.promptVersionId);
  if (instruction === undefined) {
    return `unknown prompt version: ${input.promptVersionId}`;
  }
  return { instruction, promptVersionId: input.promptVersionId };
};
