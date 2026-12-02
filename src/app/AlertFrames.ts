import { Context, Effect, Layer, Ref } from "effect";

const MAX_FRAMES = 10;

type Collecting = {
  readonly visitId: string;
  readonly waitSinceAt: number;
  readonly alertAt: number;
  readonly frameIds: ReadonlyArray<string>;
};

export class AlertFrames extends Context.Service<
  AlertFrames,
  {
    readonly startCollecting: (
      visitId: string,
      waitSinceAt: number,
      alertAt: number,
    ) => Effect.Effect<void>;
    readonly noteFrame: (frameAt: number) => Effect.Effect<void>;
    readonly takeFrameIds: (visitId: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly clear: (visitId: string) => Effect.Effect<void>;
  }
>()("AlertFrames") {}

export const AlertFramesLive: Layer.Layer<AlertFrames> = Layer.effect(
  AlertFrames,
  Effect.gen(function* () {
    const active = yield* Ref.make<Collecting | undefined>(undefined);
    const saved = yield* Ref.make(new Map<string, ReadonlyArray<string>>());

    const startCollecting = (visitId: string, waitSinceAt: number, alertAt: number) =>
      Ref.set(active, { visitId, waitSinceAt, alertAt, frameIds: [] });

    const noteFrame = (frameAt: number) =>
      Ref.update(active, (item) => {
        if (item === undefined) {
          return item;
        }
        if (frameAt < item.waitSinceAt || frameAt > item.alertAt) {
          return item;
        }
        const frameId = String(frameAt);
        if (item.frameIds.includes(frameId) || item.frameIds.length >= MAX_FRAMES) {
          return item;
        }
        return { ...item, frameIds: [...item.frameIds, frameId] };
      });

    const takeFrameIds = (visitId: string) =>
      Effect.gen(function* () {
        const collecting = yield* Ref.get(active);
        if (collecting?.visitId === visitId && collecting.frameIds.length > 0) {
          const ids = collecting.frameIds;
          yield* Ref.update(saved, (items) => new Map(items).set(visitId, ids));
          yield* Ref.set(active, undefined);
          return ids;
        }
        return (yield* Ref.get(saved)).get(visitId) ?? [];
      });

    const clear = (visitId: string) =>
      Effect.gen(function* () {
        yield* Ref.update(saved, (items) => {
          const next = new Map(items);
          next.delete(visitId);
          return next;
        });
        const collecting = yield* Ref.get(active);
        if (collecting?.visitId === visitId) {
          yield* Ref.set(active, undefined);
        }
      });

    return { startCollecting, noteFrame, takeFrameIds, clear };
  }),
);

export const AlertFramesNoop: Layer.Layer<AlertFrames> = Layer.succeed(AlertFrames, {
  startCollecting: () => Effect.void,
  noteFrame: () => Effect.void,
  takeFrameIds: () => Effect.succeed([]),
  clear: () => Effect.void,
});
