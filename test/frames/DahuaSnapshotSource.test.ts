import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { SettingsConfig, type Settings } from "../../src/config/Config.js";
import { FrameSource } from "../../src/frames/FrameSource.js";
import { makeDahuaSnapshotSource } from "../../src/frames/dahua/DahuaSnapshotSource.js";
import { startFakeDahua } from "./fakeDahuaServer.js";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const secretPassword = "example-password";

const settingsLayer = (baseUrl: string, overrides: Partial<Settings> = {}) =>
  Layer.succeed(SettingsConfig, {
    dahuaUrl: new URL(baseUrl),
    dahuaUser: "service",
    dahuaPassword: Redacted.make(secretPassword),
    dahuaChannel: 1,
    frameSeconds: 2,
    snapshotTimeoutSeconds: 1,
    waitSeconds: 10,
    emptySeconds: 15,
    reminderSeconds: 60,
    maxReminders: 5,
    telegramBotToken: Redacted.make("token"),
    telegramChatId: 1,
    httpPort: 8080,
    logLevel: "info",
    ...overrides,
  });

describe("DahuaSnapshotSource", () => {
  it.effect("returns a JPEG frame after Digest auth", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() =>
        startFakeDahua({
          password: secretPassword,
          user: "service",
          channel: 1,
          jpeg: tinyJpeg,
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => fake.close()));
      const frame = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource()),
        Effect.provide(settingsLayer(fake.baseUrl)),
      );
      assert.strictEqual(frame.jpeg[0], 0xff);
      assert.strictEqual(frame.jpeg[1], 0xd8);
    }),
  );

  it.effect("reuses the nonce on a second capture", () =>
    Effect.gen(function* () {
      let authHeaders = 0;
      const fake = yield* Effect.promise(() =>
        startFakeDahua({
          password: secretPassword,
          user: "service",
          channel: 1,
          jpeg: tinyJpeg,
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => fake.close()));
      const fetchImpl: typeof fetch = (url, init) => {
        if (init?.headers !== undefined && "Authorization" in init.headers) {
          authHeaders += 1;
        }
        return fetch(url, init);
      };
      const layer = makeDahuaSnapshotSource(fetchImpl);
      yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(layer),
        Effect.provide(settingsLayer(fake.baseUrl)),
      );
      yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(layer),
        Effect.provide(settingsLayer(fake.baseUrl)),
      );
      assert.strictEqual(authHeaders, 2);
    }),
  );

  it.effect("fails with Unauthorized on a wrong password", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() =>
        startFakeDahua({
          password: "other-password",
          user: "service",
          channel: 1,
          jpeg: tinyJpeg,
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => fake.close()));
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource()),
        Effect.provide(settingsLayer(fake.baseUrl)),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "Unauthorized");
    }),
  );

  it.effect("fails with NotAnImage when the body is not JPEG", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() =>
        startFakeDahua({
          password: secretPassword,
          user: "service",
          channel: 1,
          jpeg: tinyJpeg,
          body: new Uint8Array([0x00, 0x01]),
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => fake.close()));
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource()),
        Effect.provide(settingsLayer(fake.baseUrl)),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "NotAnImage");
    }),
  );

  it.effect("fails with HttpStatus on 500", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() =>
        startFakeDahua({
          password: secretPassword,
          user: "service",
          channel: 1,
          jpeg: tinyJpeg,
          status: 500,
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => fake.close()));
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource()),
        Effect.provide(settingsLayer(fake.baseUrl)),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "HttpStatus");
      if (error._tag === "HttpStatus") {
        assert.strictEqual(error.status, 500);
      }
    }),
  );

  it.effect("fails with Timeout when the request is aborted", () =>
    Effect.gen(function* () {
      const abortingFetch = (): Promise<never> =>
        Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource(abortingFetch)),
        Effect.provide(
          settingsLayer("http://192.0.2.10", { snapshotTimeoutSeconds: 1, dahuaChannel: 1 }),
        ),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "Timeout");
    }),
  );
});
