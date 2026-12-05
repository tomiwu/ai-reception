import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FakeDecision1Script =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown }
  | { readonly kind: "hang" };

export type RecordedDecision1Request = {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | undefined>;
  readonly body: string;
};

export type FakeDecision1Server = {
  readonly baseUrl: string;
  readonly requests: ReadonlyArray<RecordedDecision1Request>;
  readonly close: () => Promise<void>;
  readonly setScripts: (scripts: ReadonlyArray<FakeDecision1Script>) => void;
};

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });

const headersOf = (request: IncomingMessage): Record<string, string | undefined> => {
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    headers[key] = Array.isArray(value) ? value[0] : value;
  }
  return headers;
};

export const startFakeDecision1Server = (): Promise<FakeDecision1Server> =>
  new Promise((resolve) => {
    const recorded: Array<RecordedDecision1Request> = [];
    let scripts: ReadonlyArray<FakeDecision1Script> = [];
    let scriptIndex = 0;

    const nextScript = (): FakeDecision1Script | undefined => {
      const script = scripts[scriptIndex];
      if (script !== undefined) {
        scriptIndex += 1;
      }
      return script;
    };

    const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const body = await readBody(request);
        recorded.push({
          method: request.method ?? "GET",
          url: request.url ?? "",
          headers: headersOf(request),
          body,
        });
        const script = nextScript();
        if (script === undefined) {
          response.statusCode = 200;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ answers: {}, usage: { total_input_tokens: 0 } }));
          return;
        }
        if (script.kind === "hang") {
          return;
        }
        response.statusCode = script.status;
        if (script.status === 429) {
          response.setHeader("retry-after", "2");
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(script.body));
      })();
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        get requests() {
          return recorded;
        },
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((error) => (error ? closeReject(error) : closeResolve()));
          }),
        setScripts: (next) => {
          scripts = next;
          scriptIndex = 0;
        },
      });
    });
  });
