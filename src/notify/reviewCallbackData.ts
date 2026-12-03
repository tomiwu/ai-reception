import type { Zone } from "../core/zones.ts";

// Telegram allows at most 64 bytes of callback data. A frame id has 13 digits.
const REVIEW_PREFIX = "rv:";
const ALERT_PREFIX = "alt:";

export const reviewOkData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:ok`;

export const reviewBadData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:bad`;

// 2 means "2 or more persons".
export const reviewPickData = (frameId: string, zone: Zone, persons: number): string =>
  `${REVIEW_PREFIX}${frameId}:${zone === "guest" ? "g" : "s"}${Math.min(persons, 2)}`;

export const reviewDoneData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:done`;

export const alertCorrectData = (visitId: string): string => `${ALERT_PREFIX}${visitId}:ok`;

export const alertFalseData = (visitId: string): string => `${ALERT_PREFIX}${visitId}:no`;

export type ReviewCallback =
  | { readonly _tag: "Ok" | "Bad" | "Done"; readonly frameId: string }
  | {
      readonly _tag: "Pick";
      readonly frameId: string;
      readonly zone: Zone;
      readonly persons: number;
    };

export type AlertCallback = { readonly _tag: "Correct" | "False"; readonly visitId: string };

// A Correct / Wrong / pick tap on a frame review photo.
export const isFrameReviewCallback = (data: string | undefined): boolean =>
  data?.startsWith(REVIEW_PREFIX) === true;

// A Correct / False alarm tap on a guest alert message.
export const isAlertFeedbackCallback = (data: string | undefined): boolean =>
  data?.startsWith(ALERT_PREFIX) === true;

// True for the review and alert feedback buttons. The Review service handles these.
export const isReviewCallback = (data: string | undefined): boolean =>
  isFrameReviewCallback(data) || isAlertFeedbackCallback(data);

const splitData = (
  data: string | undefined,
  prefix: string,
): { readonly id: string; readonly action: string } | undefined => {
  if (data === undefined || !data.startsWith(prefix)) {
    return undefined;
  }
  const body = data.slice(prefix.length);
  const colon = body.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  return { id: body.slice(0, colon), action: body.slice(colon + 1) };
};

const PICK_PERSONS = ["0", "1", "2"];

export const parseReviewCallback = (data: string | undefined): ReviewCallback | undefined => {
  const parts = splitData(data, REVIEW_PREFIX);
  if (parts === undefined) {
    return undefined;
  }
  const frameId = parts.id;
  switch (parts.action) {
    case "ok":
      return { _tag: "Ok", frameId };
    case "bad":
      return { _tag: "Bad", frameId };
    case "done":
      return { _tag: "Done", frameId };
  }
  const zoneKey = parts.action.slice(0, 1);
  const zone: Zone | undefined = zoneKey === "g" ? "guest" : zoneKey === "s" ? "staff" : undefined;
  const persons = PICK_PERSONS.indexOf(parts.action.slice(1));
  if (zone === undefined || persons < 0) {
    return undefined;
  }
  return { _tag: "Pick", frameId, zone, persons };
};

export const parseAlertCallback = (data: string | undefined): AlertCallback | undefined => {
  const parts = splitData(data, ALERT_PREFIX);
  if (parts?.action === "ok") {
    return { _tag: "Correct", visitId: parts.id };
  }
  if (parts?.action === "no") {
    return { _tag: "False", visitId: parts.id };
  }
  return undefined;
};
