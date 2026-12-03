import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readRepoFile = (path: string): string => readFileSync(path, "utf8");

describe("loop podman scripts (issue #67)", () => {
  it("podman-env.sh writes containers.conf with cgroupfs and file events", () => {
    const env = readRepoFile("scripts/podman-env.sh");
    expect(env).toMatch(/CONTAINERS_CONF/);
    expect(env).toMatch(/cgroup_manager\s*=\s*"?cgroupfs"?/);
    expect(env).toMatch(/events_logger\s*=\s*"?file"?/);
  });

  it("start-loop.sh smoke-tests the image and rebuilds on failure", () => {
    const start = readRepoFile("scripts/start-loop.sh");
    expect(start).toMatch(/podman run.*touch \/tmp/);
    expect(start).toMatch(/build-image\.sh/);
    expect(start).toMatch(/podman rmi/);
    expect(start).not.toMatch(/image is missing\. Run scripts\/build-image\.sh/);
  });
});
