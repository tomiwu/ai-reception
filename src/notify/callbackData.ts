const ACK_PREFIX = "ack:" as const;

export const parseAckVisitId = (data: string | undefined): string | undefined => {
  if (data === undefined || !data.startsWith(ACK_PREFIX)) {
    return undefined;
  }
  const visitId = data.slice(ACK_PREFIX.length);
  if (visitId.length === 0) {
    return undefined;
  }
  return visitId;
};
