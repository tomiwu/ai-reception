import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readRepoFile = (path: string): string => readFileSync(path, "utf8");

describe("docker deploy artifacts", () => {
  it("Dockerfile matches issue #10", () => {
    const dockerfile = readRepoFile("Dockerfile");
    expect(dockerfile).toMatch(/FROM node:24\.22\.3-bookworm-slim AS build/);
    expect(dockerfile).toMatch(/FROM node:24\.22\.3-bookworm-slim\n/);
    expect(dockerfile).toMatch(/USER node/);
    expect(dockerfile).toMatch(/ENV NODE_ENV=production/);
    expect(dockerfile).toMatch(/CMD \["node", "dist\/main\.js"\]/);
    expect(dockerfile).toMatch(/node -e "require\('sharp'\)"/);
    expect(dockerfile).toMatch(/HEALTHCHECK/);
    expect(dockerfile).toMatch(/\/healthz/);
  });

  it("compose.yaml has production limits and port mapping", () => {
    const compose = readRepoFile("compose.yaml");
    expect(compose).toMatch(/restart:\s*unless-stopped/);
    expect(compose).toMatch(/mem_limit:\s*384m/);
    expect(compose).toMatch(/max-size:\s*"?10m"?/);
    expect(compose).toMatch(/max-file:\s*"?3"?/);
    expect(compose).toMatch(/8080:8080/);
  });

  it(".dockerignore excludes build context noise", () => {
    const ignore = readRepoFile(".dockerignore");
    for (const line of ["node_modules", "dist", "coverage", ".git", ".env", ".sandcastle"]) {
      expect(ignore).toContain(line);
    }
  });
});
