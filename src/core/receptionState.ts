export type ReceptionState = "EMPTY" | "STAFF_ONLY" | "GUEST_WAITING" | "SERVING";

export type ZoneOccupancy = {
  readonly guest: boolean;
  readonly staff: boolean;
};

export const receptionStateOf = (zones: ZoneOccupancy): ReceptionState => {
  if (zones.guest && zones.staff) {
    return "SERVING";
  }
  if (zones.guest) {
    return "GUEST_WAITING";
  }
  if (zones.staff) {
    return "STAFF_ONLY";
  }
  return "EMPTY";
};
