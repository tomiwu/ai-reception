import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("loop podman scripts (issue #67)", () => {
  it("podman-env.sh writes and exports containers.conf with cgroupfs and file events", () => {
    const home = mkdtempSync(join(tmpdir(), "podman-env-"));
    try {
      const out = execFileSync(
        "bash",
        ["-c", 'source scripts/podman-env.sh && printf "%s" "$CONTAINERS_CONF"'],
        { encoding: "utf8", env: { ...process.env, HOME: home } },
      );
      expect(out).toBe(join(home, ".config/containers/ai-reception/containers.conf"));
      expect(readFileSync(out, "utf8")).toBe(
        '[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\n',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("start-loop.sh smoke-tests the image and rebuilds on failure", () => {
    const start = readFileSync("scripts/start-loop.sh", "utf8");
    expect(start).toMatch(/podman run.*touch \/tmp/);
    expect(start).toMatch(/podman rmi/);
    expect(start).toMatch(/\^FROM .*\.sandcastle\/Containerfile/);
    expect(start).toMatch(/bash scripts\/build-image\.sh/);
  });
});
