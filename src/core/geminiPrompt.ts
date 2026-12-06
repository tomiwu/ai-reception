import { createHash } from "node:crypto";

export const GEMINI_INSTRUCTION =
  "For each zone image, count persons and give a confidence from 0 to 1. In the guest zone, count only waiting guests: persons who wait for service at the reception counter. Do not count passers-by, persons who photograph a QR stand, or persons who look at a phone away from the counter. In the staff zone, count persons behind a counter or at a desk. Count only real persons, not pictures, reflections or mannequins.";

export const promptVersionId = (prompt: string): string =>
  createHash("sha256").update(prompt).digest("hex").slice(0, 12);

export const GEMINI_PROMPT_VERSION_ID = promptVersionId(GEMINI_INSTRUCTION);
