import { randomBytes } from "node:crypto";
import { Clock, Context, Effect, Layer, Ref } from "effect";

const SESSION_COOKIE = "ai_reception_dashboard_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1_000;

export class DashboardSessions extends Context.Service<
  DashboardSessions,
  {
    readonly create: () => Effect.Effect<string>;
    readonly validate: (token: string | undefined) => Effect.Effect<boolean>;
    readonly cookieName: () => string;
    readonly sessionTtlMs: () => number;
  }
>()("DashboardSessions") {}

export const DashboardSessionsLive = Layer.effect(
  DashboardSessions,
  Effect.gen(function* () {
    const sessionsRef = yield* Ref.make(new Map<string, number>());
    const cookieName = () => SESSION_COOKIE;
    const sessionTtlMs = () => SESSION_TTL_MS;

    const create = () =>
      Effect.gen(function* () {
        const token = randomBytes(32).toString("hex");
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(sessionsRef, (sessions) => {
          const next = new Map(sessions);
          next.set(token, now + SESSION_TTL_MS);
          return next;
        });
        return token;
      });

    const validate = (token: string | undefined) =>
      Effect.gen(function* () {
        if (token === undefined || token.length === 0) {
          return false;
        }
        const now = yield* Clock.currentTimeMillis;
        const sessions = yield* Ref.get(sessionsRef);
        const expiresAt = sessions.get(token);
        if (expiresAt === undefined || expiresAt < now) {
          if (expiresAt !== undefined) {
            yield* Ref.update(sessionsRef, (map) => {
              const next = new Map(map);
              next.delete(token);
              return next;
            });
          }
          return false;
        }
        return true;
      });

    return { create, validate, cookieName, sessionTtlMs };
  }),
);

export const readSessionToken = (
  cookieHeader: string | undefined,
  name: string,
): string | undefined => {
  if (cookieHeader === undefined) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    if (trimmed.slice(0, eq) === name) {
      return trimmed.slice(eq + 1);
    }
  }
  return undefined;
};

export const sessionSetCookie = (name: string, token: string, maxAgeSeconds: number): string =>
  `${name}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
