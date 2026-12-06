import { Effect, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";
import { LiveOperatorSettings } from "../../config/LiveOperatorSettings.ts";
import type { OperatorSettingsStoreError } from "../../config/OperatorSettingsStore.ts";
import type { OperatorSettingsVersion } from "../../core/operatorSettings.ts";
import { DashboardLoginGuard } from "./loginGuard.ts";
import { passwordsMatch } from "./password.ts";
import {
  DashboardLoginBodySchema,
  DashboardRollbackBodySchema,
  DashboardSaveBodySchema,
  DashboardSettingsApiSchema,
} from "./schemas.ts";
import { DashboardSessions, readSessionToken, sessionSetCookie } from "./sessions.ts";
import { settingsPageHtml } from "./settingsPage.ts";

const status = (code: number) => HttpServerResponse.empty({ status: code });

const adminPassword = Effect.map(SettingsConfig, (settings) => settings.dashboardAdminPassword);

// 403 when no admin password is set (read-only). 401 when there is no valid session.
const withWriteAuth = <E, R>(handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  Effect.gen(function* () {
    if ((yield* adminPassword) === undefined) {
      return status(403);
    }
    const sessions = yield* DashboardSessions;
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!(yield* sessions.validate(readSessionToken(request.headers.cookie)))) {
      return status(401);
    }
    return yield* handler;
  });

const writeResult = (write: Effect.Effect<OperatorSettingsVersion, OperatorSettingsStoreError>) =>
  write.pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        HttpServerResponse.json(
          { ok: false, reason: error.reason },
          { status: error.reason === "version_not_found" ? 404 : 500 },
        ),
      onSuccess: (version) => HttpServerResponse.json({ ok: true, versionId: version.id }),
    }),
  );

const getApi = Effect.gen(function* () {
  const liveSettings = yield* LiveOperatorSettings;
  const sessions = yield* DashboardSessions;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const versions = yield* liveSettings.listVersions();
  return {
    writable: (yield* adminPassword) !== undefined,
    authenticated: yield* sessions.validate(readSessionToken(request.headers.cookie)),
    live: yield* liveSettings.snapshot(),
    versions: versions.map(({ settings: _settings, ...meta }) => meta),
  };
}).pipe(Effect.flatMap(HttpServerResponse.schemaJson(DashboardSettingsApiSchema)));

const loginHandler = Effect.gen(function* () {
  const password = yield* adminPassword;
  if (password === undefined) {
    return status(403);
  }
  const body = yield* HttpServerRequest.schemaBodyJson(DashboardLoginBodySchema).pipe(
    Effect.option,
  );
  if (Option.isNone(body)) {
    return status(400);
  }
  const guard = yield* DashboardLoginGuard;
  if (yield* guard.isLocked()) {
    return status(429);
  }
  if (!passwordsMatch(body.value.password, Redacted.value(password))) {
    yield* guard.recordFailure();
    return status(401);
  }
  yield* guard.onSuccess();
  const sessions = yield* DashboardSessions;
  const token = yield* sessions.create();
  return yield* HttpServerResponse.json(
    { ok: true },
    { headers: { "set-cookie": sessionSetCookie(token) } },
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
    return yield* writeResult(liveSettings.applySave(body.value));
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
    return yield* writeResult(liveSettings.applyRollback(body.value));
  }),
);

export const OperatorSettingsRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/settings", HttpServerResponse.html(settingsPageHtml)),
  HttpRouter.add("GET", "/api/operator-settings", getApi),
  HttpRouter.add("POST", "/api/operator-settings/login", loginHandler),
  HttpRouter.add("POST", "/api/operator-settings/save", saveHandler),
  HttpRouter.add("POST", "/api/operator-settings/rollback", rollbackHandler),
);
