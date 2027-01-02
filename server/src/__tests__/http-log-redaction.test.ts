import { createServer, request } from "node:http";
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import { pinoHttp } from "pino-http";
import supertest from "supertest";
import { describe, expect, it } from "vitest";
import { HTTP_LOG_REDACT_PATHS, buildFailedRequestLogProps } from "../middleware/http-log-redaction.js";

describe("HTTP logger redaction", () => {
  it("defines the HTTP auth and cookie header paths that must be redacted", () => {
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.authorization");
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.cookie");
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('res.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["proxy-authorization"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-csrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-xsrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-api-key"]');
  });

  it("logs the field names of a failed direct message, never what the engineer wrote", () => {
    const body = { messageId: "message-1", content: "mật khẩu tủ điện", caption: { messageId: "message-2", content: "tầng 3" } };
    const request = { originalUrl: "/api/integrations/discord/dm/inbound", url: "/integrations/discord/dm/inbound", body };

    for (const response of [{ statusCode: 503 }, { statusCode: 500, __errorContext: { error: { message: "capture_not_filed" }, reqBody: body } }]) {
      const props = buildFailedRequestLogProps(request, response);
      expect(props.reqBodyFields).toEqual(["caption", "content", "messageId"]);
      expect(JSON.stringify(props)).not.toMatch(/mật khẩu|tầng 3/u);
    }
  });

  it("redacts request and response header secrets from pino-http output", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const httpLogger = pinoHttp({ logger });
    const server = createServer((req, res) => {
      httpLogger(req, res);
      res.setHeader("set-cookie", "sid=response-secret");
      res.end("ok");
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected server to listen on an ephemeral TCP port");
      }

      await new Promise<void>((resolve, reject) => {
        const client = request(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/redaction-check",
            headers: {
              authorization: "Bearer auth-secret",
              cookie: "sid=request-secret",
              "set-cookie": "proxy-secret",
            },
          },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", reject);
        client.end();
      });

      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    expect(output).not.toMatch(/auth-secret|request-secret|proxy-secret|response-secret/);

    const log = JSON.parse(output.trim()) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(log.req.headers.authorization).toBe("[Redacted]");
    expect(log.req.headers.cookie).toBe("[Redacted]");
    expect(log.req.headers["set-cookie"]).toBe("[Redacted]");
    expect(log.res.headers["set-cookie"]).toBe("[Redacted]");
  });
});

describe("failed request log props", () => {
  const SECRET_MARKER = "SECRETMARKERt0ken7f3a91";

  function createCapturingApp() {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(express.json());
    app.use(pinoHttp({ logger: pino({ level: "debug" }, stream), customProps: buildFailedRequestLogProps }));
    const fail = (req: express.Request, res: express.Response) => {
      const status = Number(req.get("x-test-status") ?? 500);
      if (req.get("x-test-context") === "yes") {
        (res as unknown as { __errorContext: unknown }).__errorContext = {
          error: { message: "forced failure" },
          method: req.method,
          url: req.originalUrl,
          reqBody: req.body,
          reqParams: req.params,
          reqQuery: req.query,
        };
      }
      res.status(status).json({ error: "forced failure" });
    };
    app.post("/api/companies/:companyId/secrets", fail);
    app.post("/api/secrets/:id/rotate", fail);
    app.post("/api/companies/:companyId/me/user-secrets", fail);
    app.patch("/api/agents/:id", fail);
    return { app, chunks };
  }

  const cases = [
    {
      name: "company secret create",
      method: "post" as const,
      path: "/api/companies/c1/secrets",
      body: { name: "duplicate-name", value: SECRET_MARKER },
      expectsBodyFields: ["name", "value"],
    },
    {
      name: "company secret rotate",
      method: "post" as const,
      path: "/api/secrets/secret-1/rotate",
      body: { value: SECRET_MARKER },
      expectsBodyFields: ["value"],
    },
    {
      name: "user secret create",
      method: "post" as const,
      path: "/api/companies/c1/me/user-secrets",
      body: { definitionKey: "demo_key", value: SECRET_MARKER },
      expectsBodyFields: ["definitionKey", "value"],
    },
    {
      name: "agent update",
      method: "patch" as const,
      path: "/api/agents/agent-1",
      body: {
        name: "agent-name",
        adapterConfig: {
          env: {
            API_TOKEN: SECRET_MARKER,
            PLAIN_ENTRY: { type: "plain", value: SECRET_MARKER },
          },
        },
      },
      expectsBodyFields: null,
    },
  ];

  const matrix = cases.flatMap((testCase) =>
    [400, 409, 500].flatMap((status) =>
      [false, true].map((withContext) => ({ ...testCase, status, withContext })),
    ),
  );

  it.each(matrix)(
    "$name ($status, errorContext=$withContext) logs no secret marker",
    async (testCase) => {
      const { app, chunks } = createCapturingApp();
      chunks.length = 0;

      await supertest(app)
        [testCase.method](testCase.path)
        .set("x-test-status", String(testCase.status))
        .set("x-test-context", testCase.withContext ? "yes" : "no")
        .send(testCase.body)
        .expect(testCase.status);

      await new Promise((resolve) => setImmediate(resolve));
      const output = chunks.join("");
      expect(output).not.toContain(SECRET_MARKER);

      const logs = output
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logs.length).toBeGreaterThan(0);
      const log = logs[logs.length - 1];

      if (testCase.expectsBodyFields) {
        expect(log.reqBody).toBeUndefined();
        expect(log.reqBodyFields).toEqual([...testCase.expectsBodyFields].sort());
      } else {
        const reqBody = log.reqBody as { adapterConfig: { env: Record<string, unknown> } };
        expect(reqBody.adapterConfig.env.API_TOKEN).toBe("[REDACTED]");
        expect((reqBody.adapterConfig.env.PLAIN_ENTRY as Record<string, unknown>).value).toBe(
          "[REDACTED]",
        );
      }
    },
  );
});
