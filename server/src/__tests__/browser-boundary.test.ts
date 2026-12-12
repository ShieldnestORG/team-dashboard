import cors from "cors";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { CORS_ALLOWED_ORIGINS, frameGuard, isDeployedFrontEndOrigin } from "../middleware/browser-boundary.js";
import { shouldEnablePrivateHostnameGuard } from "../middleware/private-hostname-guard.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const local = useLocalServer();

function corsApp() {
  const app = express();
  app.use(cors({ origin: CORS_ALLOWED_ORIGINS, credentials: true }));
  app.use(frameGuard);
  app.get("/ping", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

describe("CORS allow-list", () => {
  for (const origin of [
    "https://evil.example/localhost",
    "https://attacker-localhost.example",
    "http://localhost.attacker.example",
    "https://evilcoherencedaddy.com",
    "http://app.coherencedaddy.com",
    "http://preview.vercel.app",
    "https://vercel.app.attacker.example",
    "https://someone-elses-app.vercel.app",
    "https://team-dashboard-evil.vercel.app",
    "https://team-dashboard-q3wbse774-shieldnestorg.vercel.app",
  ]) {
    it(`does not reflect ${origin}`, async () => {
      const res = await request(local.via(corsApp())).get("/ping").set("Origin", origin);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
  }

  for (const origin of [
    "https://coherencedaddy.com",
    "https://api.coherencedaddy.com",
    "https://team-dashboard-cyan.vercel.app",
    "http://localhost:5173",
  ]) {
    it(`reflects ${origin}`, async () => {
      const res = await request(local.via(corsApp())).get("/ping").set("Origin", origin);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
    });
  }
});

describe("deployed front-end origins (better-auth redirect targets)", () => {
  it("accepts our Vercel deployments and coherencedaddy.com hosts over https", () => {
    expect(isDeployedFrontEndOrigin("https://team-dashboard-cyan.vercel.app")).toBe(true);
    expect(isDeployedFrontEndOrigin("https://affiliates.coherencedaddy.com")).toBe(true);
    expect(isDeployedFrontEndOrigin("https://coherencedaddy.com")).toBe(true);
  });

  it("rejects look-alikes, plain http and localhost", () => {
    expect(isDeployedFrontEndOrigin("https://evilcoherencedaddy.com")).toBe(false);
    expect(isDeployedFrontEndOrigin("https://x.vercel.app")).toBe(false);
    expect(isDeployedFrontEndOrigin("https://coherencedaddy-p3b0df94y-shieldnestorg.vercel.app")).toBe(false);
    expect(isDeployedFrontEndOrigin("http://team-dashboard-cyan.vercel.app")).toBe(false);
    expect(isDeployedFrontEndOrigin("http://localhost:5173")).toBe(false);
    expect(isDeployedFrontEndOrigin("")).toBe(false);
  });
});

describe("frame guard", () => {
  it("lets only the same origin frame a response", async () => {
    const res = await request(local.via(corsApp())).get("/ping");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["content-security-policy"]).toBe("frame-ancestors 'self'");
  });
});

describe("shouldEnablePrivateHostnameGuard", () => {
  it("enables the guard for local_trusted private deployments", () => {
    expect(shouldEnablePrivateHostnameGuard({ deploymentMode: "local_trusted", deploymentExposure: "private" })).toBe(true);
  });
  it("enables the guard for authenticated private deployments", () => {
    expect(shouldEnablePrivateHostnameGuard({ deploymentMode: "authenticated", deploymentExposure: "private" })).toBe(true);
  });
  it("leaves public deployments to sign-in", () => {
    expect(shouldEnablePrivateHostnameGuard({ deploymentMode: "authenticated", deploymentExposure: "public" })).toBe(false);
    expect(shouldEnablePrivateHostnameGuard({ deploymentMode: "local_trusted", deploymentExposure: "public" })).toBe(false);
  });
});
