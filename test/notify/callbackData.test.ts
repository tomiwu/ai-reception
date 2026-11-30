import { describe, expect, it } from "vitest";
import { parseAckVisitId } from "../../src/notify/callbackData.ts";

describe("parseAckVisitId", () => {
  it("parses ack prefix", () => {
    expect(parseAckVisitId("ack:visit-10000")).toBe("visit-10000");
    expect(parseAckVisitId("bad")).toBeUndefined();
    expect(parseAckVisitId("ack:")).toBeUndefined();
    expect(parseAckVisitId(undefined)).toBeUndefined();
  });
});
