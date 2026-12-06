import { createHash, timingSafeEqual } from "node:crypto";

// Hash both sides so compare time does not depend on password length.
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

export const passwordsMatch = (given: string, expected: string): boolean =>
  timingSafeEqual(digest(given), digest(expected));
