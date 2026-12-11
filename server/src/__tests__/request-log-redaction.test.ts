import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import express, { type NextFunction, type Request, type Response } from "express";
import pino from "pino";
import { pinoHttp } from "pino-http";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { httpLogCustomProps, httpLogOptions } from "../middleware/logger.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const PASSWORD = "pw-should-not-log";

function signInBody() {
  return { email: "a@example.com", password: PASSWORD };
}

function makeReq(body: unknown): Request {
  return {
    method: "POST",
    url: "/api/auth/sign-in/email",
    originalUrl: "/api/auth/sign-in/email",
    body,
    params: {},
    query: {},
  } as unknown as Request;
}

function makeRes(statusCode: number): Response {
  const res = {
    statusCode,
    status: vi.fn(),
    json: vi.fn(),
  } as unknown as Response;
  (res.status as unknown as ReturnType<typeof vi.fn>).mockReturnValue(res);
  return res;
}

function logProps(req: Request, res: Response) {
  return httpLogCustomProps(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
  );
}

describe("request log redaction", () => {
  it("redacts the password from logged props on a 401 sign-in", () => {
    const req = makeReq(signInBody());
    const res = makeRes(401);

    const props = logProps(req, res);

    expect(JSON.stringify(props)).not.toContain(PASSWORD);
    expect(props.reqBody).toEqual({ email: "a@example.com", password: "[redacted]" });
    // The request itself is left untouched.
    expect(req.body).toEqual(signInBody());
  });

  it("redacts the password from the error-context body and its logged props", () => {
    const req = makeReq(signInBody());
    const res = makeRes(500) as any;

    errorHandler(new Error("boom"), req, res, vi.fn() as unknown as NextFunction);

    expect(JSON.stringify(res.__errorContext.reqBody)).not.toContain(PASSWORD);
    expect(res.__errorContext.reqBody).toEqual({
      email: "a@example.com",
      password: "[redacted]",
    });
    expect(JSON.stringify(logProps(req, res))).not.toContain(PASSWORD);
    expect(req.body).toEqual(signInBody());
  });

  it("redacts sensitive keys at any depth, including inside arrays, case-insensitively", () => {
    const body = {
      email: "a@example.com",
      profile: {
        name: "A",
        NewPassword: "np-should-not-log",
        factors: [{ kind: "totp", OTP: "123456" }, { kind: "backup", code: "c-should-not-log" }],
      },
      keys: [{ apiKey: "k-should-not-log", label: "main" }],
      Authorization: "Bearer t-should-not-log",
      secret: { nested: "s-should-not-log" },
    };
    const original = structuredClone(body);
    const req = makeReq(body);

    const props = logProps(req, makeRes(400));
    const logged = JSON.stringify(props);

    for (const value of [
      "np-should-not-log",
      "123456",
      "c-should-not-log",
      "k-should-not-log",
      "t-should-not-log",
      "s-should-not-log",
    ]) {
      expect(logged).not.toContain(value);
    }
    expect(props.reqBody).toEqual({
      email: "a@example.com",
      profile: {
        name: "A",
        NewPassword: "[redacted]",
        factors: [
          { kind: "totp", OTP: "[redacted]" },
          { kind: "backup", code: "[redacted]" },
        ],
      },
      keys: [{ apiKey: "[redacted]", label: "main" }],
      Authorization: "[redacted]",
      secret: "[redacted]",
    });
    expect(req.body).toEqual(original);
  });
});

describe("request log redaction of queries, params, URLs and headers", () => {
  const local = useLocalServer();

  it("redacts sensitive query and route params from logged props and the error context", () => {
    const req = {
      ...makeReq(undefined),
      originalUrl: "/api/sharers/p-should-not-log/7?token=q-should-not-log&page=2",
      query: { token: "q-should-not-log", page: "2" },
      params: { code: "p-should-not-log", id: "7" },
    } as unknown as Request;

    const plain = logProps(req, makeRes(404));
    expect(plain.reqQuery).toEqual({ token: "[redacted]", page: "2" });
    expect(plain.reqParams).toEqual({ code: "[redacted]", id: "7" });

    const res = makeRes(500) as any;
    errorHandler(new Error("boom"), req, res, vi.fn() as unknown as NextFunction);
    const logged = JSON.stringify({ ctx: res.__errorContext, props: logProps(req, res) });
    expect(logged).not.toContain("q-should-not-log");
    expect(logged).not.toContain("p-should-not-log");
    expect(res.__errorContext.url).toBe("/api/sharers/[redacted]/7?token=[redacted]&page=2");
    expect(req.query).toEqual({ token: "q-should-not-log", page: "2" });
  });

  it("covers common credential key spellings and keeps ordinary fields", () => {
    const props = logProps(
      makeReq({
        access_token: "a-should-not-log",
        refreshToken: "r-should-not-log",
        client_secret: "c-should-not-log",
        "x-api-key": "x-should-not-log",
        passwordConfirm: "pc-should-not-log",
        maxTokens: 512,
        tokenCount: 3,
      }),
      makeRes(400),
    );
    expect(props.reqBody).toEqual({
      access_token: "[redacted]",
      refreshToken: "[redacted]",
      client_secret: "[redacted]",
      "x-api-key": "[redacted]",
      passwordConfirm: "[redacted]",
      maxTokens: 512,
      tokenCount: 3,
    });
  });

  it("redacts tokens in logged URLs and credentials in logged headers", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const app = express();
    app.use(pinoHttp({ logger: pino({ level: "debug" }, stream), ...httpLogOptions }));
    app.get("/api/portal/auth", (_req, res) => {
      res.cookie("sess", "set-should-not-log");
      res.status(200).send("ok");
    });
    app.get("/api/portal/missing", (_req, res) => {
      res.status(404).json({ error: "not found" });
    });
    app.get("/api/invites/:token/onboarding", (_req, res) => {
      res.status(200).send("ok");
    });

    for (const path of [
      "/api/portal/auth?token=url-should-not-log&next=%2Fhome",
      "/api/portal/missing?token=url2-should-not-log",
      "/api/invites/path-should-not-log/onboarding",
      // Same kind of secret, sent with escapes the router decodes.
      "/api/invites/enc%2Dshould%2dnot-log/onboarding",
    ]) {
      await request(local.via(app))
        .get(path)
        .set("Cookie", "sess=cookie-should-not-log")
        .set("Authorization", "Bearer auth-should-not-log")
        .set("X-Intel-Key", "intel-should-not-log")
        .set("Stripe-Signature", "sig-should-not-log")
        .set("X-Request-Id", "req-1");
    }
    for (let i = 0; i < 50 && lines.length < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(lines).toHaveLength(4);
    const logged = lines.join("");
    for (const value of [
      "url-should-not-log",
      "url2-should-not-log",
      "cookie-should-not-log",
      "auth-should-not-log",
      "set-should-not-log",
      "intel-should-not-log",
      "sig-should-not-log",
      "path-should-not-log",
      "should%2dnot",
    ]) {
      expect(logged).not.toContain(value);
    }
    const first = JSON.parse(lines[0]!);
    expect(first.msg).toBe("GET /api/portal/auth?token=[redacted]&next=%2Fhome 200");
    // The serialized req is taken before routing, so it carries no url.
    expect(first.req.url).toBeUndefined();
    expect(first.req.headers.cookie).toBe("[redacted]");
    expect(first.req.headers.authorization).toBe("[redacted]");
    expect(first.res.headers["set-cookie"]).toBe("[redacted]");
    // Ordinary headers stay readable.
    expect(first.req.headers["x-request-id"]).toBe("req-1");
    expect(first.req.headers.host).toMatch(/^127\.0\.0\.1:/);
    expect(first.res.headers["content-type"]).toMatch(/^text\/html/);
    const third = JSON.parse(lines[2]!);
    expect(third.msg).toBe("GET /api/invites/[redacted]/onboarding 200");
    expect(third.req.url).toBeUndefined();
    expect(JSON.parse(lines[3]!).msg).toBe("GET /api/invites/[redacted]/onboarding 200");
  });
});
