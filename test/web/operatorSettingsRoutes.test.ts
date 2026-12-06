import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Redacted, type Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  LiveOperatorSettings,
  LiveOperatorSettingsLive,
} from "../../src/config/LiveOperatorSettings.ts";
import { DashboardLoginGuardLive } from "../../src/web/settings/loginGuard.ts";
import { OperatorSettingsRoutes } from "../../src/web/settings/routes.ts";
import { DashboardSessionsLive } from "../../src/web/settings/sessions.ts";
import { baseSettings, payloadFromSnapshot } from "./dashboardSettingsTestUtil.ts";

const password = "example-dashboard-admin-password";

const serverLayer = (settings: Settings) =>
  HttpRouter.serve(OperatorSettingsRoutes, { disableListenLog: true }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(LiveOperatorSettingsLive, DashboardSessionsLive, DashboardLoginGuardLive),
    ),
    Layer.provideMerge(Layer.succeed(SettingsConfig, settings)),
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
  );

type Ctx = Layer.Success<ReturnType<typeof serverLayer>>;

const withServer = (
  extra: Partial<Settings>,
  run: (origin: string) => Effect.Effect<void, never, Ctx | Scope.Scope>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "operator-settings-routes-"))),
    (dir) =>
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            serverLayer({ ...baseSettings, dataDir: dir, ...extra }),
          );
          const address = Context.get(context, HttpServer.HttpServer).address;
          yield* run(HttpServer.formatAddress(address)).pipe(Effect.provide(context));
        }),
      ),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const request = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init);
    return { status: response.status, headers: response.headers, text: await response.text() };
  });

const post = (url: string, body: unknown, cookie?: string) =>
  request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie === undefined ? {} : { cookie }) },
    body: JSON.stringify(body),
  });

const login = (origin: string, given: string) =>
  post(`${origin}/api/operator-settings/login`, { password: given });

const sessionCookie = (setCookie: string | null) => (setCookie ?? "").split(";")[0] ?? "";

describe("operator settings routes", () => {
  it.live("without the admin password env all writes are rejected", () =>
    withServer({}, (origin) =>
      Effect.gen(function* () {
        const api = yield* request(`${origin}/api/operator-settings`);
        expect(api.status).toBe(200);
        const body = JSON.parse(api.text);
        expect(body.writable).toBe(false);
        expect(body.authenticated).toBe(false);
        expect((yield* login(origin, "anything")).status).toBe(403);
        const live = yield* LiveOperatorSettings;
        const settings = payloadFromSnapshot(yield* live.snapshot());
        expect((yield* post(`${origin}/api/operator-settings/save`, { settings })).status).toBe(
          403,
        );
        expect(
          (yield* post(`${origin}/api/operator-settings/rollback`, { versionId: "abcdef0123" }))
            .status,
        ).toBe(403);
        const page = yield* request(`${origin}/settings`);
        expect(page.status).toBe(200);
        expect(page.text).toContain("data.authenticated");
        expect(page.text).toContain("Could not load settings.");
        expect(page.text).not.toContain("innerHTML");
      }),
    ),
  );

  it.live("a write without a session is rejected", () =>
    withServer({ dashboardAdminPassword: Redacted.make(password) }, (origin) =>
      Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const settings = payloadFromSnapshot(yield* live.snapshot());
        const save = (cookie?: string) =>
          post(`${origin}/api/operator-settings/save`, { settings }, cookie);
        expect((yield* save()).status).toBe(401);
        expect((yield* save("ai_reception_dashboard_session=forged")).status).toBe(401);
      }),
    ),
  );

  it.live("login, save and rollback apply at once without a restart", () =>
    withServer({ dashboardAdminPassword: Redacted.make(password) }, (origin) =>
      Effect.gen(function* () {
        const live = yield* LiveOperatorSettings;
        const first = yield* live.snapshot();

        const ok = yield* login(origin, password);
        expect(ok.status).toBe(200);
        const setCookie = ok.headers.get("set-cookie") ?? "";
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("SameSite=Lax");
        const cookie = sessionCookie(setCookie);

        const saved = yield* post(
          `${origin}/api/operator-settings/save`,
          {
            settings: { ...payloadFromSnapshot(first), liveAlertEvaluator: "decision1" },
            note: "<img src=x>",
          },
          cookie,
        );
        expect(saved.status).toBe(200);
        expect((yield* live.snapshot()).liveAlertEvaluator).toBe("decision1");

        const anon = JSON.parse((yield* request(`${origin}/api/operator-settings`)).text);
        expect(anon.authenticated).toBe(false);
        const api = JSON.parse(
          (yield* request(`${origin}/api/operator-settings`, { headers: { cookie } })).text,
        );
        expect(api.writable).toBe(true);
        expect(api.authenticated).toBe(true);
        expect(api.live.liveAlertEvaluator).toBe("decision1");
        expect(api.versions).toHaveLength(2);
        expect(api.versions[0]).not.toHaveProperty("settings");

        const rolledBack = yield* post(
          `${origin}/api/operator-settings/rollback`,
          { versionId: first.liveVersionId },
          cookie,
        );
        expect(rolledBack.status).toBe(200);
        const afterRollback = yield* live.snapshot();
        expect(afterRollback.liveAlertEvaluator).toBe("flash_lite");
        expect(afterRollback.liveVersionId).not.toBe(first.liveVersionId);

        const missing = yield* post(
          `${origin}/api/operator-settings/rollback`,
          { versionId: "0000000000" },
          cookie,
        );
        expect(missing.status).toBe(404);
        const invalid = yield* post(
          `${origin}/api/operator-settings/save`,
          { settings: { thresholds: { noulYesMin: 2 } } },
          cookie,
        );
        expect(invalid.status).toBe(400);
        const partial = yield* post(
          `${origin}/api/operator-settings/save`,
          { settings: { thresholds: { noulYesMin: 0.61 } } },
          cookie,
        );
        expect(partial.status).toBe(400);
        const unchanged = yield* live.snapshot();
        expect(unchanged.liveVersionId).toBe(afterRollback.liveVersionId);
        expect(unchanged.thresholds.noulYesMin).not.toBe(0.61);
      }),
    ),
  );

  it.live("after repeated failures even the correct password is refused", () =>
    withServer(
      { dashboardAdminPassword: Redacted.make(password), dashboardLoginMaxFailuresPerMinute: 2 },
      (origin) =>
        Effect.gen(function* () {
          expect((yield* login(origin, "wrong-1")).status).toBe(401);
          expect((yield* login(origin, "wrong-2")).status).toBe(401);
          expect((yield* login(origin, "wrong-3")).status).toBe(429);
          const locked = yield* login(origin, password);
          expect(locked.status).toBe(429);
          expect(locked.headers.get("set-cookie")).toBeNull();
        }),
    ),
  );
});
