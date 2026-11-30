import { Clock, Context, Effect, Layer, Ref, Semaphore } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decide,
  emptyGateState,
  type GateDecisionReason,
  type GateState,
  remember,
} from "../core/motionGate.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../core/rateLimit.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { Labeler, type LabelerError, LabelerRateLimited, type ZoneLabel } from "./Labeler.ts";

export type GatedZoneLabel = ZoneLabel & { readonly reused: boolean };

export type GatedLabelOutcome = {
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly gate: { readonly reason: GateDecisionReason };
};

type GatedState = {
  readonly gate: GateState;
  readonly rateLimit: RateLimitState;
  readonly last: { readonly labels: ReadonlyArray<ZoneLabel>; readonly at: number } | undefined;
  readonly lastRateLimitWarnAt: number | undefined;
};

const WARN_INTERVAL_MS = 60_000;

const withReused = (
  labels: ReadonlyArray<ZoneLabel>,
  reused: boolean,
): ReadonlyArray<GatedZoneLabel> => labels.map((label) => ({ ...label, reused }));

export class GatedLabeler extends Context.Service<
  GatedLabeler,
  {
    readonly label: (
      crops: ReadonlyArray<ZoneCrop>,
    ) => Effect.Effect<GatedLabelOutcome, LabelerError>;
  }
>()("GatedLabeler") {}

export const makeGatedLabeler = () =>
  Layer.effect(
    GatedLabeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const inner = yield* Labeler;
      const stateRef = yield* Ref.make<GatedState>({
        gate: emptyGateState(),
        rateLimit: emptyRateLimitState(),
        last: undefined,
        lastRateLimitWarnAt: undefined,
      });
      // One call at a time, so the gate and the rate limit see each call.
      const lock = yield* Semaphore.make(1);
      const gateSettings = {
        motionThreshold: settings.motionThreshold ?? 6,
        maxLabelAgeSeconds: settings.maxLabelAgeSeconds ?? 60,
      };
      const maxCallsPerMinute = settings.llmMaxCallsPerMinute ?? 12;
      const maxAgeMs = gateSettings.maxLabelAgeSeconds * 1_000;

      const reuseOrFail = (
        fresh: ReadonlyArray<ZoneLabel> | undefined,
        error: LabelerError,
        reason: GateDecisionReason,
      ): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        fresh === undefined
          ? Effect.fail(error)
          : Effect.succeed({ labels: withReused(fresh, true), gate: { reason } });

      const label = (
        crops: ReadonlyArray<ZoneCrop>,
      ): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        lock.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const state = yield* Ref.get(stateRef);
            const fresh =
              state.last !== undefined && now - state.last.at <= maxAgeMs
                ? state.last.labels
                : undefined;

            const decision = decide(state.gate, crops, now, gateSettings);
            if (fresh !== undefined && !decision.call) {
              return { labels: withReused(fresh, true), gate: { reason: decision.reason } };
            }

            const take = tryTake(state.rateLimit, now, maxCallsPerMinute);
            if (!take.allowed) {
              const lastWarn = state.lastRateLimitWarnAt;
              if (lastWarn === undefined || now - lastWarn >= WARN_INTERVAL_MS) {
                yield* Effect.logWarning({ event: "label_rate_limited" });
                yield* Ref.set(stateRef, { ...state, lastRateLimitWarnAt: now });
              }
              return yield* reuseOrFail(fresh, new LabelerRateLimited({}), decision.reason);
            }

            yield* Ref.set(stateRef, { ...state, rateLimit: take.state });
            return yield* inner.label(crops).pipe(
              Effect.tap((labels) =>
                Ref.update(stateRef, (current) => ({
                  ...current,
                  gate: remember(current.gate, crops, now),
                  last: { labels, at: now },
                })),
              ),
              Effect.map((labels) => ({
                labels: withReused(labels, false),
                gate: { reason: decision.reason },
              })),
              Effect.catch((error) => reuseOrFail(fresh, error, decision.reason)),
            );
          }),
        );

      return { label };
    }),
  );

export const GatedLabelerLive = makeGatedLabeler();
