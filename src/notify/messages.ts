import type { NotifierEditKind } from "./Visit.ts";

export const formatClockTime = (instantMillis: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(instantMillis));

export const formatWaitedDuration = (waitedSeconds: number): string => {
  const minutes = Math.floor(waitedSeconds / 60);
  const seconds = waitedSeconds % 60;
  if (minutes > 0 && seconds > 0) {
    return `${minutes} min ${seconds} s`;
  }
  if (minutes > 0) {
    return `${minutes} min`;
  }
  return `${seconds} s`;
};

export const waitMessageText = (startedAtMillis: number, timeZone: string): string =>
  `Guest waiting at the reception (since ${formatClockTime(startedAtMillis, timeZone)}).`;

export const reminderMessageText = (
  reminderIndex: number,
  maxReminders: number,
  waitedSeconds: number,
): string =>
  `Reminder ${reminderIndex}/${maxReminders}: guest still waiting (${formatWaitedDuration(waitedSeconds)}).`;

export const editMessageText = (kind: NotifierEditKind, timeZone: string): string => {
  switch (kind._tag) {
    case "Coming":
      return `Coming: ${kind.name} (${formatClockTime(kind.atMillis, timeZone)}).`;
    case "CameraUnavailable":
      return "Camera not available.";
    case "FalseAlarm":
      return "Marked as false alarm.";
  }
};

export const staffCameReplyText = (
  atMillis: number,
  waitedSeconds: number,
  timeZone: string,
): string =>
  `Receptionist came at ${formatClockTime(atMillis, timeZone)}, guest waited ${waitedSeconds} s.`;

export const guestLeftReplyText = (
  atMillis: number,
  waitedSeconds: number,
  timeZone: string,
): string =>
  `Guest left at ${formatClockTime(atMillis, timeZone)} after ${waitedSeconds} s, nobody came.`;

export const ackCallbackData = (visitId: string): string => `ack:${visitId}`;
