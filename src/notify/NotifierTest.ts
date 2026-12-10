import { Context, Effect, Layer, Ref } from "effect";
import { Notifier, type NotifierService } from "./Notifier.ts";
import type { NotifierEditKind, Visit } from "./Visit.ts";

export type RecordedNotifierCall =
  | { readonly _tag: "sendWait"; readonly visit: Visit }
  | {
      readonly _tag: "sendReminder";
      readonly visit: Visit;
      readonly reminderIndex: number;
      readonly waitedSeconds: number;
    }
  | { readonly _tag: "sendEventReply"; readonly visit: Visit; readonly text: string }
  | { readonly _tag: "edit"; readonly visit: Visit; readonly kind: NotifierEditKind };

export class NotifierTestRecorder extends Context.Service<
  NotifierTestRecorder,
  {
    readonly calls: Effect.Effect<ReadonlyArray<RecordedNotifierCall>>;
    readonly clear: Effect.Effect<void>;
  }
>()("NotifierTestRecorder") {}

const makeNotifier = (calls: Ref.Ref<ReadonlyArray<RecordedNotifierCall>>): NotifierService => ({
  restoreVisitMessage: () => Effect.void,
  sendWait: (visit, _photo) =>
    Ref.update(calls, (items) => [...items, { _tag: "sendWait", visit } as const]).pipe(
      Effect.as({ messageId: 1001, hasPhoto: false }),
    ),
  sendReminder: (visit, reminderIndex, waitedSeconds) =>
    Ref.update(calls, (items) => [
      ...items,
      { _tag: "sendReminder", visit, reminderIndex, waitedSeconds } as const,
    ]).pipe(Effect.asVoid),
  sendEventReply: (visit, text) =>
    Ref.update(calls, (items) => [...items, { _tag: "sendEventReply", visit, text } as const]).pipe(
      Effect.asVoid,
    ),
  edit: (visit, kind) =>
    Ref.update(calls, (items) => [...items, { _tag: "edit", visit, kind } as const]).pipe(
      Effect.asVoid,
    ),
});

export const NotifierTestLive: Layer.Layer<Notifier | NotifierTestRecorder> = Layer.effectContext(
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
    return Context.make(Notifier, makeNotifier(calls)).pipe(
      Context.add(NotifierTestRecorder, {
        calls: Ref.get(calls),
        clear: Ref.set(calls, []),
      }),
    );
  }),
);
