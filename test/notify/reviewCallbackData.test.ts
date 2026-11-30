import { describe, expect, it } from "vitest";
import {
  alertCorrectData,
  alertFalseData,
  isReviewCallback,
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
    expect(parseReviewCallback(reviewPickData("1000", "staff", 0))).toEqual({
      _tag: "Pick",
      frameId: "1000",
      zone: "staff",
      persons: 0,
    });
    expect(parseReviewCallback(reviewDoneData("1000"))).toEqual({
      _tag: "Done",
      frameId: "1000",
    });
  });

  it("stores 2 or more persons as 2", () => {
    expect(reviewPickData("1000", "guest", 5)).toBe(reviewPickData("1000", "guest", 2));
  });

  it("rejects bad review data", () => {
    for (const data of [undefined, "ack:visit-1", "rv:", "rv::ok", "rv:1000", "rv:1000:x1"]) {
      expect(parseReviewCallback(data)).toBeUndefined();
    }
    for (const data of ["rv:1000:g3", "rv:1000:g", "rv:1000:g10", "rv:1000:x"]) {
      expect(parseReviewCallback(data)).toBeUndefined();
    }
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
    expect(parseAlertCallback("alt:visit-1000:maybe")).toBeUndefined();
    expect(parseAlertCallback("alt::ok")).toBeUndefined();
  });

  it("routes review and alert data by prefix, not the ack data", () => {
    expect(isReviewCallback(reviewOkData("1000"))).toBe(true);
    expect(isReviewCallback(alertFalseData("visit-1000"))).toBe(true);
    expect(isReviewCallback("ack:visit-1000")).toBe(false);
    expect(isReviewCallback(undefined)).toBe(false);
  });

  it("keeps callback data within 64 bytes", () => {
    const frameId = "1234567890123";
    const visitId = "visit-1234567890123";
    const all = [
      reviewOkData(frameId),
      reviewBadData(frameId),
      reviewDoneData(frameId),
      reviewPickData(frameId, "staff", 2),
      alertCorrectData(visitId),
      alertFalseData(visitId),
    ];
    for (const data of all) {
      expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
    }
  });
});
