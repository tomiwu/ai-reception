import { Stream } from "effect";

const textEncoder = new TextEncoder();

export const sseText = (text: string): Uint8Array => textEncoder.encode(text);

// One `: keep-alive` comment every 15 s. The first comment comes after 15 s.
export const keepAlives: Stream.Stream<Uint8Array> = Stream.tick("15 seconds").pipe(
  Stream.drop(1),
  Stream.map(() => sseText(": keep-alive\n\n")),
);
