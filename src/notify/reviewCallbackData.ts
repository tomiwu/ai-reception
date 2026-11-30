import type { Zone } from "../core/zones.ts";

const REVIEW_PREFIX = "rv:" as const;
const ALERT_PREFIX = "alt:" as const;

const MAX_CALLBACK_BYTES = 64;

export const reviewOkData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:ok`;

export const reviewBadData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:bad`;

export const reviewPickData = (frameId: string, zone: Zone, persons: number): string =>
  `${REVIEW_PREFIX}${frameId}:${zone === "guest" ? "g" : "s"}${persons >= 2 ? "2" : String(persons)}`;

export const reviewDoneData = (frameId: string): string => `${REVIEW_PREFIX}${frameId}:done`;

export const alertCorrectData = (visitId: string): string => `${ALERT_PREFIX}${visitId}:ok`;

export const alertFalseData = (visitId: string): string => `${ALERT_PREFIX}${visitId}:no`;

export type ReviewCallback =
  | { readonly _tag: "Ok"; readonly frameId: string }
  | { readonly _tag: "Bad"; readonly frameId: string }
  | {
      readonly _tag: "Pick";
      readonly frameId: string;
      readonly zone: Zone;
      readonly persons: number;
    }
  | { readonly _tag: "Done"; readonly frameId: string };

export type AlertCallback =
  | { readonly _tag: "Correct"; readonly visitId: string }
  | { readonly _tag: "False"; readonly visitId: string };

const frameIdPart = (part: string): string | undefined => {
  if (part.length === 0) {
    return undefined;
  }
  return part;
};

export const parseReviewCallback = (data: string | undefined): ReviewCallback | undefined => {
  if (data === undefined || !data.startsWith(REVIEW_PREFIX)) {
    return undefined;
  }
  const body = data.slice(REVIEW_PREFIX.length);
  const colon = body.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const frameId = frameIdPart(body.slice(0, colon));
  const action = body.slice(colon + 1);
  if (frameId === undefined) {
    return undefined;
  }
  if (action === "ok") {
    return { _tag: "Ok", frameId };
  }
  if (action === "bad") {
    return { _tag: "Bad", frameId };
  }
  if (action === "done") {
    return { _tag: "Done", frameId };
  }
  if (action.length === 2 && (action[0] === "g" || action[0] === "s")) {
    const zone: Zone = action[0] === "g" ? "guest" : "staff";
    const persons = action[1] === "2" ? 2 : Number(action[1]);
    if (!Number.isInteger(persons) || persons < 0 || persons > 2) {
      return undefined;
    }
    return { _tag: "Pick", frameId, zone, persons };
  }
  return undefined;
};

export const parseAlertCallback = (data: string | undefined): AlertCallback | undefined => {
  if (data === undefined || !data.startsWith(ALERT_PREFIX)) {
    return undefined;
  }
  const body = data.slice(ALERT_PREFIX.length);
  const colon = body.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const visitId = frameIdPart(body.slice(0, colon));
  if (visitId === undefined) {
    return undefined;
  }
  const action = body.slice(colon + 1);
  if (action === "ok") {
    return { _tag: "Correct", visitId };
  }
  if (action === "no") {
    return { _tag: "False", visitId };
  }
  return undefined;
};

export const callbackDataWithinLimit = (data: string): boolean =>
  Buffer.byteLength(data, "utf8") <= MAX_CALLBACK_BYTES;
