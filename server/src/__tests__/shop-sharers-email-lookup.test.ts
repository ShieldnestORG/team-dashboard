// ---------------------------------------------------------------------------
// Shop sharers — the email lookup is exact (case-insensitive), never a pattern.
//
// `_` and `%` are legal in an address and are SQL wildcards, so a LIKE-style
// lookup on user input can hand back another person's referral code and masked
// email. Real embedded Postgres: the SQL comparison is what is under test.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../services/email-templates.js", () => ({
  sendTransactional: vi.fn(async () => undefined),
  sendSharerWelcomeEmail: vi.fn(async () => undefined),
}));

import { createDb, shopSharers } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { shopSharersRoutes } from "../routes/shop-sharers.js";
import { shopSharersService } from "../services/shop-sharers.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const support = await getEmbeddedPostgresTestSupport();
const pgvectorOnlyBlocker =
  !support.supported && /pgvector|vector/i.test(support.reason ?? "");
const dbMode: "fullChain" | "noPgvector" | "skip" = support.supported
  ? "fullChain"
  : pgvectorOnlyBlocker
    ? "noPgvector"
    : "skip";
const describeDb = dbMode === "skip" ? describe.skip : describe;
if (dbMode === "skip") {
  console.warn(
    `Skipping shop sharers lookup test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
}

describeDb("shop sharers email lookup (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  const local = useLocalServer();

  beforeAll(async () => {
    const tempDb =
      dbMode === "fullChain"
        ? await startEmbeddedPostgresTestDatabase("shop-sharers-lookup-")
        : await startNoPgvectorTestDatabase("shop-sharers-lookup-novec-");
    db = "db" in tempDb ? tempDb.db : createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;
    await db
      .insert(shopSharers)
      .values({ email: "jane.doe@example.com", referralCode: "victim1" });
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it.each([
    "%@%.%",
    "jane_doe@example.com",
    "jane.do_@example.com",
    "jane%@example.com",
  ])("%s matches nobody else's row", async (email) => {
    expect(await shopSharersService(db).getByEmail(email)).toBeNull();
  });

  it("still finds the same address in another case", async () => {
    const row = await shopSharersService(db).getByEmail("Jane.Doe@Example.COM");
    expect(row?.referralCode).toBe("victim1");
  });

  it("POST /sharers with %@%.% does not return another person's code or email", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/shop", shopSharersRoutes(db));

    const res = await request(local.via(app))
      .post("/api/shop/sharers")
      .send({ email: "%@%.%" });

    expect(res.status).toBe(201);
    expect(res.body.sharer.referralCode).not.toBe("victim1");
    expect(res.body.sharer.emailMasked).not.toContain("example.com");
  });
});
