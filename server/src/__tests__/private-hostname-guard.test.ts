import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { privateHostnameGuard } from "../middleware/private-hostname-guard.js";
import { useLocalServer } from "./helpers/supertest-server.js";

function createApp(opts: { enabled: boolean; allowedHostnames?: string[]; bindHost?: string; trustProxy?: number }) {
  const app = express();
  if (opts.trustProxy) app.set("trust proxy", opts.trustProxy);
  app.use(
    privateHostnameGuard({
      enabled: opts.enabled,
      allowedHostnames: opts.allowedHostnames ?? [],
      bindHost: opts.bindHost ?? "0.0.0.0",
    }),
  );
  app.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });
  app.get("/dashboard", (_req, res) => {
    res.status(200).send("ok");
  });
  return app;
}

const local = useLocalServer();

describe("privateHostnameGuard", () => {
  it("allows requests when disabled", async () => {
    const app = createApp({ enabled: false });
    const res = await request(local.via(app)).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("allows loopback hostnames", async () => {
    const app = createApp({ enabled: true });
    const res = await request(local.via(app)).get("/api/health").set("Host", "localhost:3100");
    expect(res.status).toBe(200);
  });

  it("allows explicitly configured hostnames", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["dotta-macbook-pro"] });
    const res = await request(local.via(app)).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("blocks unknown hostnames with remediation command", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["some-other-host"] });
    const res = await request(local.via(app)).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(403);
    expect(res.body?.error).toContain("please run pnpm paperclipai allowed-hostname dotta-macbook-pro");
  });

  it("blocks unknown hostnames on page routes with plain-text remediation command", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["some-other-host"] });
    const res = await request(local.via(app)).get("/dashboard").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(403);
    expect(res.text).toContain("please run pnpm paperclipai allowed-hostname dotta-macbook-pro");
  }, 20_000);

  it("ignores X-Forwarded-Host when no proxy is trusted", async () => {
    const app = createApp({ enabled: true });
    const res = await request(local.via(app))
      .get("/api/health")
      .set("Host", "rebound.example:3100")
      .set("X-Forwarded-Host", "localhost");
    expect(res.status).toBe(403);
  });

  it("reads X-Forwarded-Host behind a trusted proxy", async () => {
    const app = createApp({ enabled: true, trustProxy: 1 });
    const res = await request(local.via(app))
      .get("/api/health")
      .set("Host", "proxy-internal:3100")
      .set("X-Forwarded-Host", "localhost");
    expect(res.status).toBe(200);
  });
});
