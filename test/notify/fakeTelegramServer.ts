import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FakeTelegramScript =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown }
  | { readonly kind: "close" };

type RecordedRequest = {
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly bodyBytes: Uint8Array;
  readonly contentType: string | undefined;
};

export type FakeTelegramServer = {
  readonly baseUrl: string;
  readonly token: string;
  readonly requests: ReadonlyArray<RecordedRequest>;
  readonly close: () => Promise<void>;
  readonly setScripts: (scripts: ReadonlyArray<FakeTelegramScript>) => void;
  // Without a script, `getUpdates` gives the pushed updates, after a short wait when there are none.
  readonly pushUpdate: (update: unknown) => void;
};

const readBody = (
  request: IncomingMessage,
): Promise<{ readonly text: string; readonly bytes: Uint8Array }> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      resolve({ text: bytes.toString("utf8"), bytes });
    });
    request.on("error", reject);
  });

export const startFakeTelegramServer = (): Promise<FakeTelegramServer> =>
  new Promise((resolve) => {
    const recorded: Array<RecordedRequest> = [];
    let scripts: ReadonlyArray<FakeTelegramScript> = [];
    let scriptIndex = 0;
    let pendingUpdates: Array<unknown> = [];
    let nextMessageId = 1;

    const nextScript = (): FakeTelegramScript | undefined => {
      const script = scripts[scriptIndex];
      if (script !== undefined) {
        scriptIndex += 1;
      }
      return script;
    };

    const defaultResult = async (apiMethod: string): Promise<unknown> => {
      if (
        apiMethod === "sendMessage" ||
        apiMethod === "sendPhoto" ||
        apiMethod === "editMessageText" ||
        apiMethod === "editMessageCaption" ||
        apiMethod === "editMessageReplyMarkup"
      ) {
        nextMessageId += 1;
        return { message_id: nextMessageId - 1 };
      }
      if (apiMethod !== "getUpdates") {
        return true;
      }
      if (pendingUpdates.length === 0) {
        await new Promise((done) => setTimeout(done, 20));
      }
      const updates = pendingUpdates;
      pendingUpdates = [];
      return updates;
    };

    const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const body = await readBody(request);
        const url = request.url ?? "";
        const apiMethod = url.split("/").at(-1) ?? "unknown";
        recorded.push({
          method: apiMethod,
          url,
          body: body.text,
          bodyBytes: body.bytes,
          contentType: request.headers["content-type"],
        });
        const script = nextScript();
        if (script === undefined) {
          response.statusCode = 200;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ ok: true, result: await defaultResult(apiMethod) }));
          return;
        }
        if (script.kind === "close") {
          request.socket.on("error", () => undefined);
          request.socket.destroy();
          return;
        }
        response.statusCode = script.status;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(script.body));
      })();
    });

    server.on("clientError", () => undefined);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        token: "123456:example-token",
        get requests() {
          return recorded;
        },
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((error) => {
              if (error === undefined) {
                closeResolve();
              } else {
                closeReject(error);
              }
            });
          }),
        setScripts: (next) => {
          scripts = next;
          scriptIndex = 0;
        },
        pushUpdate: (update) => {
          pendingUpdates.push(update);
        },
      });
    });
  });
