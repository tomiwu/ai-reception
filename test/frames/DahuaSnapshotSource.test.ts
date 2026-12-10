import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Redacted, Stream } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { makeDahuaSnapshotSource } from "../../src/frames/dahua/DahuaSnapshotSource.ts";
import { FrameSource } from "../../src/frames/FrameSource.ts";
import { FrameStreamStatusLive } from "../../src/frames/FrameStreamStatus.ts";
import { makeFrameStream } from "../../src/frames/frameStream.ts";
import { type FakeDahuaOptions, startFakeDahua } from "./fakeDahuaServer.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const secretPassword = "example-password";

const settingsLayer = (baseUrl: string, overrides: Partial<Settings> = {}) =>
  Layer.succeed(SettingsConfig, {
    dahuaUrl: new URL(baseUrl),
    dahuaUser: "service",
    dahuaPassword: Redacted.make(secretPassword),
    dahuaChannel: 1,
    frameSeconds: 2,
    snapshotTimeoutSeconds: 5,
    waitSeconds: 10,
    visitGoneSeconds: 180,
    visitReopenCooldownSeconds: 120,
    reminderSeconds: 60,
    maxReminders: 5,
    telegramBotToken: Redacted.make("token"),
    telegramChatIds: [1],
    httpPort: 8080,
    logLevel: "info",
    guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
    cropMaxSide: 512,
    geminiApiKey: Redacted.make("example-gemini-key"),
    geminiModel: "gemini-flash-lite-latest",
    geminiBaseUrl: new URL("https://generativelanguage.googleapis.com"),
    llmTimeoutSeconds: 15,
    motionThreshold: 6,
    maxLabelAgeSeconds: 60,
    llmMaxCallsPerMinute: 12,
    telegramSnapshot: "off",
    ...overrides,
  });

const authField = (header: string | undefined, name: string): string | undefined => {
  if (header === undefined) {
    return undefined;
  }
  const match = new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^,\\s]+))`).exec(header);
  return match?.[1] ?? match?.[2];
};

const openFake = (options: Partial<FakeDahuaOptions> & Pick<FakeDahuaOptions, "channel">) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDahua({
        password: secretPassword,
        user: "service",
        jpeg: tinyJpeg,
        ...options,
      }),
    ),
    (fake) => Effect.promise(() => fake.close()),
  );

const withSource = (baseUrl: string, overrides: Partial<Settings> = {}) =>
  Effect.provide(makeDahuaSnapshotSource().pipe(Layer.provide(settingsLayer(baseUrl, overrides))));

describe("DahuaSnapshotSource", () => {
  it.effect("returns a JPEG frame after Digest auth", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1 });
      const frame = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl),
      );
      assert.strictEqual(frame.jpeg[0], 0xff);
      assert.strictEqual(frame.jpeg[1], 0xd8);
      assert.strictEqual(fake.requests[0]?.url, "/cgi-bin/snapshot.cgi?channel=1");
      assert.strictEqual(authField(fake.requests[1]?.authorization, "nc"), "00000001");
    }),
  );

  it.effect("sends DAHUA_CHANNEL as the channel query", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 2 });
      yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl, { dahuaChannel: 2 }),
      );
      assert.strictEqual(fake.requests[0]?.url, "/cgi-bin/snapshot.cgi?channel=2");
    }),
  );

  it.effect("reuses the nonce and increments nc", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1 });
      yield* Effect.gen(function* () {
        const source = yield* FrameSource;
        yield* source.capture();
        yield* source.capture();
      }).pipe(withSource(fake.baseUrl));
      assert.strictEqual(fake.requests.length, 3);
      assert.strictEqual(fake.requests[0]?.authorization, undefined);
      assert.strictEqual(authField(fake.requests[1]?.authorization, "nc"), "00000001");
      assert.strictEqual(authField(fake.requests[2]?.authorization, "nc"), "00000002");
      assert.strictEqual(
        authField(fake.requests[1]?.authorization, "nonce"),
        authField(fake.requests[2]?.authorization, "nonce"),
      );
    }),
  );

  it.effect("asks for a new challenge when the cached nonce is rejected", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1, rotateNonceAfterSuccess: true });
      yield* Effect.gen(function* () {
        const source = yield* FrameSource;
        yield* source.capture();
        yield* source.capture();
      }).pipe(withSource(fake.baseUrl));
      assert.strictEqual(fake.requests.length, 4);
      assert.strictEqual(authField(fake.requests[2]?.authorization, "nc"), "00000002");
      assert.strictEqual(authField(fake.requests[3]?.authorization, "nc"), "00000001");
      assert.strictEqual(
        authField(fake.requests[2]?.authorization, "nonce") ===
          authField(fake.requests[3]?.authorization, "nonce"),
        false,
      );
    }),
  );

  it.effect("advances nc after an authenticated HTTP error", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1, authorizedFailures: 1, status: 500 });
      const result = yield* Effect.gen(function* () {
        const source = yield* FrameSource;
        const error = yield* source.capture().pipe(Effect.flip);
        const frame = yield* source.capture();
        return { error, frame };
      }).pipe(withSource(fake.baseUrl));
      assert.strictEqual(result.error._tag, "HttpStatus");
      if (result.error._tag === "HttpStatus") {
        assert.strictEqual(result.error.status, 500);
      }
      assert.strictEqual(result.frame.jpeg[0], 0xff);
      assert.strictEqual(fake.requests.length, 3);
      assert.strictEqual(authField(fake.requests[1]?.authorization, "nc"), "00000001");
      assert.strictEqual(authField(fake.requests[2]?.authorization, "nc"), "00000002");
    }),
  );

  it.effect("rejects a wrong digest response with 401", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1 });
      const response = yield* Effect.promise(() =>
        fetch(`${fake.baseUrl}/cgi-bin/snapshot.cgi?channel=1`, {
          headers: {
            Authorization:
              'Digest username="service", realm="example-realm", nonce="a7f3d9f1b2e4c5d6e7f8a9b0c1d2e3f4", uri="/cgi-bin/snapshot.cgi?channel=1", response="00000000000000000000000000000000", qop=auth, nc=00000001, cnonce="0a4f113b"',
          },
        }),
      );
      assert.strictEqual(response.status, 401);
    }),
  );

  it.effect("fails with Unauthorized on a wrong password", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1, password: "other-password" });
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "Unauthorized");
    }),
  );

  it.effect("fails with NotAnImage when the body is not JPEG", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1, body: new Uint8Array([0x00, 0x01]) });
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "NotAnImage");
    }),
  );

  it.effect("fails with HttpStatus on 500", () =>
    Effect.gen(function* () {
      const fake = yield* openFake({ channel: 1, status: 500 });
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "HttpStatus");
      if (error._tag === "HttpStatus") {
        assert.strictEqual(error.status, 500);
      }
    }),
  );

  it.effect("fails with Timeout when the server does not answer", () =>
    Effect.gen(function* () {
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const fake = yield* openFake({ channel: 1, hang: true, onRequest: () => markStarted() });
      const done = yield* Deferred.make<string>();
      yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        withSource(fake.baseUrl, { snapshotTimeoutSeconds: 5 }),
        Effect.flip,
        Effect.flatMap((error) => Deferred.succeed(done, error._tag)),
        Effect.forkDetach({ startImmediately: true }),
      );
      yield* Effect.promise(() => started);
      assert.strictEqual(yield* Deferred.isDone(done), false);
      yield* TestClock.adjust(4_999);
      assert.strictEqual(yield* Deferred.isDone(done), false);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Deferred.await(done), "Timeout");
    }),
  );

  it.effect("stamps the frame when the JPEG arrives, not when the request starts", () =>
    Effect.gen(function* () {
      let sendBody: () => void = () => undefined;
      const bodyArrives = new Promise<void>((resolve) => {
        sendBody = resolve;
      });
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const slowBody = () => {
        markStarted();
        return Promise.resolve({
          status: 200,
          headers: { get: () => null },
          arrayBuffer: () => bodyArrives.then(() => tinyJpeg.slice().buffer),
        });
      };
      const fiber = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource(slowBody)),
        Effect.provide(settingsLayer("http://192.0.2.10")),
        Effect.forkDetach({ startImmediately: true }),
      );
      yield* Effect.promise(() => started);
      yield* TestClock.adjust(4_000);
      sendBody();
      const frame = yield* Fiber.join(fiber);
      assert.strictEqual(frame.at, 4_000);
    }),
  );

  it.effect("fails with Network when the body cannot be read", () =>
    Effect.gen(function* () {
      const failingBody = () =>
        Promise.resolve({
          status: 200,
          headers: { get: () => null },
          arrayBuffer: () => Promise.reject(new Error(`read ${secretPassword}`)),
        });
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource(failingBody)),
        Effect.provide(settingsLayer("http://192.0.2.10")),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "Network");
      if (error._tag === "Network") {
        assert.strictEqual(error.reason.includes(secretPassword), false);
      }
    }),
  );

  it.effect("fails with Network and the log hides the password", () =>
    Effect.gen(function* () {
      const failingFetch = (): Promise<never> =>
        Promise.reject(new Error(`connect failed ${secretPassword}`));
      const error = yield* FrameSource.pipe(
        Effect.flatMap((source) => source.capture()),
        Effect.provide(makeDahuaSnapshotSource(failingFetch)),
        Effect.provide(settingsLayer("http://192.0.2.10")),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "Network");
      if (error._tag === "Network") {
        assert.strictEqual(error.reason.includes(secretPassword), false);
        assert.strictEqual(error.reason.includes("[redacted]"), true);
      }

      const { stream } = yield* makeFrameStream(30).pipe(
        Effect.provide(makeDahuaSnapshotSource(failingFetch)),
        Effect.provide(settingsLayer("http://192.0.2.10")),
        Effect.provide(FrameStreamStatusLive),
      );
      const fiber = yield* Stream.runDrain(stream).pipe(
        Effect.forkDetach({ startImmediately: true }),
      );
      let text = "";
      for (let attempt = 0; attempt < 20 && !text.includes("frame_capture_failed"); attempt++) {
        yield* Effect.promise(() => Promise.resolve());
        text = (yield* TestConsole.logLines).map(String).join("\n");
      }
      yield* Fiber.interrupt(fiber);
      assert.strictEqual(text.includes("frame_capture_failed"), true);
      assert.strictEqual(text.includes("Network"), true);
      assert.strictEqual(text.includes(secretPassword), false);
    }),
  );
});
