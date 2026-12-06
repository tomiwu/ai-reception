import { randomBytes } from "node:crypto";
import { Clock, Context, Effect, Layer, Ref } from "effect";

const SESSION_COOKIE = "ai_reception_dashboard_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1_000;

// In-memory sessions. A restart logs out all operators.
export class DashboardSessions extends Context.Service<
  DashboardSessions,
  {
    readonly create: () => Effect.Effect<string>;
    readonly validate: (token: string | undefined) => Effect.Effect<boolean>;
  }
>()("DashboardSessions") {}

export const DashboardSessionsLive = Layer.effect(
  DashboardSessions,
  Effect.gen(function* () {
    const sessionsRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

    // Each change also removes the expired sessions.
    const update = (now: number, change: (sessions: Map<string, number>) => void) =>
      Ref.update(sessionsRef, (sessions) => {
        const next = new Map([...sessions].filter(([, expiresAt]) => expiresAt >= now));
        change(next);
        return next;
      });

    const create = () =>
      Effect.gen(function* () {
        const token = randomBytes(32).toString("hex");
        const now = yield* Clock.currentTimeMillis;
        yield* update(now, (sessions) => sessions.set(token, now + SESSION_TTL_MS));
        return token;
      });

    const validate = (token: string | undefined) =>
      Effect.gen(function* () {
        if (token === undefined) {
          return false;
        }
        const now = yield* Clock.currentTimeMillis;
        const expiresAt = (yield* Ref.get(sessionsRef)).get(token);
        return expiresAt !== undefined && expiresAt >= now;
      });

    return { create, validate };
  }),
);

export const readSessionToken = (cookieHeader: string | undefined): string | undefined => {
  for (const part of cookieHeader?.split(";") ?? []) {
    const [name, ...rest] = part.trim().split("=");
    const value = rest.join("=");
    if (name === SESSION_COOKIE && value.length > 0) {
      return value;
    }
  }
  return undefined;
};

export const sessionSetCookie = (token: string): string =>
  `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1_000}`;
