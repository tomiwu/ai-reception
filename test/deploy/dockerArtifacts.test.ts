import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

const root = process.cwd();

const readRepoFile = (relativePath: string): string =>
  readFileSync(join(root, relativePath), "utf8");

describe("docker deploy artifacts", () => {
  it.effect("Dockerfile matches issue #10", () =>
    Effect.sync(() => {
      const dockerfile = readRepoFile("Dockerfile");
      expect(dockerfile).toMatch(/FROM node:24\.22\.3-bookworm-slim AS build/);
      expect(dockerfile).toMatch(/FROM node:24\.22\.3-bookworm-slim\n/);
      expect(dockerfile).toMatch(/USER node/);
      expect(dockerfile).toMatch(/ENV NODE_ENV=production/);
      expect(dockerfile).toMatch(/CMD \["node", "dist\/main\.js"\]/);
      expect(dockerfile).toMatch(/node -e "require\('sharp'\)"/);
      expect(dockerfile).not.toMatch(/HEALTHCHECK/);
    }),
  );

  it.effect("compose.yaml has production limits and port mapping", () =>
    Effect.sync(() => {
      const compose = readRepoFile("compose.yaml");
      expect(compose).toMatch(/restart:\s*unless-stopped/);
      expect(compose).toMatch(/mem_limit:\s*384m/);
      expect(compose).toMatch(/max-size:\s*"?10m"?/);
      expect(compose).toMatch(/max-file:\s*"?3"?/);
      expect(compose).toMatch(/8080:8080/);
    }),
  );

  it.effect(".dockerignore excludes build context noise", () =>
    Effect.sync(() => {
      const ignore = readRepoFile(".dockerignore");
      for (const line of ["node_modules", "dist", "coverage", ".git", ".env", ".sandcastle"]) {
        expect(ignore).toContain(line);
      }
    }),
  );
});
