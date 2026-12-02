import type { ReceptionState } from "../core/receptionState.ts";

export const DASHBOARD_EVENT_TIME_ZONE = "Europe/Warsaw";
export const DASHBOARD_RECENT_LIMIT = 20;

export type ReceptionStateUi = {
  readonly label: string;
  readonly colour: "grey" | "blue" | "red" | "green";
  readonly pulse: boolean;
};

export const receptionStateUi: Record<ReceptionState, ReceptionStateUi> = {
  EMPTY: { label: "Nobody at the desk", colour: "grey", pulse: false },
  STAFF_ONLY: { label: "Receptionist at the desk", colour: "blue", pulse: false },
  GUEST_WAITING: { label: "Guest waiting", colour: "red", pulse: true },
  SERVING: { label: "Guest being served", colour: "green", pulse: false },
};

// The page script gets the functions below as source text.
// Each function must not use imports or module constants.

export const formatWaitMmSs = (totalSeconds: number): string => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(Math.floor(safe / 60))}:${pad(safe % 60)}`;
};

// The server sends waitSeconds. The browser adds the time since it got the event.
// This does not use the browser wall clock, so a wrong screen clock has no effect.
export const waitSecondsNow = (
  waitSeconds: number,
  receivedAtMillis: number,
  nowMillis: number,
): number => waitSeconds + Math.max(0, Math.floor((nowMillis - receivedAtMillis) / 1_000));

export const formatEventTime = (instantMillis: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(instantMillis));
