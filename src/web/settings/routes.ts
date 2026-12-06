import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";
import { OperatorSettingsStoreError } from "../../config/OperatorSettingsStore.ts";
import { LiveOperatorSettings } from "../../config/LiveOperatorSettings.ts";
import { passwordsMatch } from "./password.ts";
import { DashboardLoginGuard } from "./loginGuard.ts";
import {
  DashboardLoginBodySchema,
  DashboardRollbackBodySchema,
  DashboardSaveBodySchema,
  DashboardSettingsApiSchema,
} from "./schemas.ts";
import { DashboardSessions, readSessionToken, sessionSetCookie } from "./sessions.ts";
import { settingsPageHtml } from "./settingsPage.ts";

const status = (code: number) => HttpServerResponse.empty({ status: code });
const writesEnabled = Effect.gen(function* () {
  const { dashboardAdminPassword } = yield* SettingsConfig;
  return dashboardAdminPassword !== undefined;
});

const sessionAuthorized = Effect.gen(function* () {
  const sessions = yield* DashboardSessions;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = readSessionToken(request.headers.cookie, sessions.cookieName());
  return yield* sessions.validate(token);
});

const withWriteAuth = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | SettingsConfig | DashboardSessions | HttpServerRequest.HttpServerRequest
> =>
  Effect.gen(function* () {
    if (!(yield* writesEnabled)) {
      return status(403);
    }
    if (!(yield* sessionAuthorized)) {
      return status(401);
    }
    return yield* handler;
  });

const apiPayload = Effect.gen(function* () {
  const liveSettings = yield* LiveOperatorSettings;
  const live = yield* liveSettings.snapshot();
  const versions = yield* liveSettings.listVersions();
  const writable = yield* writesEnabled;
  return {
    writable,
    live,
    versions: versions.map((version) => ({
      id: version.id,
      createdAt: version.createdAt,
      kind: version.kind,
      ...(version.note === undefined ? {} : { note: version.note }),
      ...(version.rollbackFrom === undefined ? {} : { rollbackFrom: version.rollbackFrom }),
    })),
  };
});

const settingsApiJson = HttpServerResponse.schemaJson(DashboardSettingsApiSchema);

const getApi = apiPayload.pipe(Effect.flatMap(settingsApiJson));

const loginHandler = Effect.gen(function* () {
  const { dashboardAdminPassword } = yield* SettingsConfig;
  if (dashboardAdminPassword === undefined) {
    return status(403);
  }
  const body = yield* HttpServerRequest.schemaBodyJson(DashboardLoginBodySchema).pipe(
    Effect.option,
  );
  if (Option.isNone(body)) {
    return status(400);
  }
  const guard = yield* DashboardLoginGuard;
  const expected = Redacted.value(dashboardAdminPassword);
  if (!passwordsMatch(body.value.password, expected)) {
    const allowed = yield* guard.recordFailure();
    return allowed ? status(401) : status(429);
  }
  yield* guard.onSuccess();
  const sessions = yield* DashboardSessions;
  const token = yield* sessions.create();
  const maxAge = Math.floor(sessions.sessionTtlMs() / 1_000);
  return yield* HttpServerResponse.json(
    { ok: true },
    {
      headers: {
        "set-cookie": sessionSetCookie(sessions.cookieName(), token, maxAge),
      },
    },
  );
});

const saveHandler = withWriteAuth(
  Effect.gen(function* () {
    const body = yield* HttpServerRequest.schemaBodyJson(DashboardSaveBodySchema).pipe(
      Effect.option,
    );
    if (Option.isNone(body)) {
      return status(400);
    }
    const liveSettings = yield* LiveOperatorSettings;
    const version = yield* liveSettings
      .applySave({
        settings: body.value.settings,
        ...(body.value.note === undefined ? {} : { note: body.value.note }),
      })
      .pipe(Effect.catchTag("OperatorSettingsStoreError", () => Effect.succeed(undefined)));
    if (version === undefined) {
      return status(400);
    }
    return yield* HttpServerResponse.json({ ok: true, versionId: version.id });
  }),
);

const rollbackHandler = withWriteAuth(
  Effect.gen(function* () {
    const body = yield* HttpServerRequest.schemaBodyJson(DashboardRollbackBodySchema).pipe(
      Effect.option,
    );
    if (Option.isNone(body)) {
      return status(400);
    }
    const liveSettings = yield* LiveOperatorSettings;
    return yield* liveSettings
      .applyRollback({
        versionId: body.value.versionId,
        ...(body.value.note === undefined ? {} : { note: body.value.note }),
      })
      .pipe(
        Effect.matchEffect({
          onFailure: (error) => {
            const reason = error instanceof OperatorSettingsStoreError ? error.reason : "failed";
            return HttpServerResponse.json({ ok: false, reason }, { status: 400 });
          },
          onSuccess: (version) => HttpServerResponse.json({ ok: true, versionId: version.id }),
        }),
      );
  }),
);

const settingsHtml = HttpServerResponse.html(settingsPageHtml);

export const OperatorSettingsRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/settings", settingsHtml),
  HttpRouter.add("GET", "/api/operator-settings", getApi),
  HttpRouter.add("POST", "/api/operator-settings/login", loginHandler),
  HttpRouter.add("POST", "/api/operator-settings/save", saveHandler),
  HttpRouter.add("POST", "/api/operator-settings/rollback", rollbackHandler),
);
