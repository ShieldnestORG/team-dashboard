import type { IncomingMessage, ServerResponse } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { httpLogCustomProps } from "../middleware/logger.js";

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
