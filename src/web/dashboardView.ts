import type { ReceptionState } from "../core/receptionState.ts";

export const DASHBOARD_EVENT_TIME_ZONE = "Europe/Warsaw";
export const DASHBOARD_RECENT_LIMIT = 20;

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const formatWaitMmSs = (totalSeconds: number): string => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${pad2(minutes)}:${pad2(seconds)}`;
};

export type ReceptionStateUi = {
  readonly label: string;
  readonly className: string;
};

export const receptionStateUi: Record<ReceptionState, ReceptionStateUi> = {
  EMPTY: { label: "Nobody at the desk", className: "state-empty" },
  STAFF_ONLY: { label: "Receptionist at the desk", className: "state-staff" },
  GUEST_WAITING: { label: "Guest waiting", className: "state-guest" },
  SERVING: { label: "Guest being served", className: "state-serving" },
};

export const formatDashboardEventTime = (
  instantMillis: number,
  timeZone: string = DASHBOARD_EVENT_TIME_ZONE,
): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(instantMillis));
