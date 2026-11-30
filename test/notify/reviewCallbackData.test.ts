import { describe, expect, it } from "vitest";
import {
  alertCorrectData,
  alertFalseData,
  callbackDataWithinLimit,
  parseAlertCallback,
  parseReviewCallback,
  reviewBadData,
  reviewDoneData,
  reviewOkData,
  reviewPickData,
} from "../../src/notify/reviewCallbackData.ts";

describe("reviewCallbackData", () => {
  it("parses review callbacks", () => {
    expect(parseReviewCallback(reviewOkData("1000"))).toEqual({
      _tag: "Ok",
      frameId: "1000",
    });
    expect(parseReviewCallback(reviewBadData("1000"))).toEqual({
      _tag: "Bad",
      frameId: "1000",
    });
    expect(parseReviewCallback(reviewPickData("1000", "guest", 2))).toEqual({
      _tag: "Pick",
      frameId: "1000",
      zone: "guest",
      persons: 2,
    });
    expect(parseReviewCallback(reviewDoneData("1000"))).toEqual({
      _tag: "Done",
      frameId: "1000",
    });
    expect(parseReviewCallback("ack:visit-1")).toBeUndefined();
  });

  it("parses alert feedback callbacks", () => {
    expect(parseAlertCallback(alertCorrectData("visit-1000"))).toEqual({
      _tag: "Correct",
      visitId: "visit-1000",
    });
    expect(parseAlertCallback(alertFalseData("visit-1000"))).toEqual({
      _tag: "False",
      visitId: "visit-1000",
    });
  });

  it("keeps callback data within 64 bytes", () => {
    const frameId = "1234567890123";
    const visitId = "visit-1234567890123";
    expect(callbackDataWithinLimit(reviewOkData(frameId))).toBe(true);
    expect(callbackDataWithinLimit(reviewPickData(frameId, "staff", 2))).toBe(true);
    expect(callbackDataWithinLimit(alertFalseData(visitId))).toBe(true);
  });
});
