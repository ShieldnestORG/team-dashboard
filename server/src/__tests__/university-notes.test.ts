// ---------------------------------------------------------------------------
// Coherent Ones University — member NOTES store backend test (no live Stripe,
// no network). The persisted in-lesson "write this down" prompts.
//
// Integration tests against a REAL embedded Postgres with the full migration
// chain applied (incl. 0124_university_notes), through the REAL mounted Express
// portal route, authenticated with a real issueSession() cookie. Proves:
//   - 403 for a logged-in NON-member (membership gate, GET + POST + DELETE)
//   - 400 on missing lessonSlug / noteKey
//   - POST saves a note and returns it
//   - SAME (lesson, noteKey) re-POST is idempotent (no duplicate row; body +
//     updated_at refreshed)
//   - GET returns the member's notes, newest first
//   - GET?lessonSlug=<slug> filters to a single lesson
//   - DELETE removes a note
//   - saving a note sends its text to our own index server and nowhere else
//   - a lesson note gets its title from its own first words; nothing is stored
//   - a free note keeps the title box for the member; a stored title always wins
//
// Skips cleanly (NO fake pass) if embedded Postgres is unavailable, matching
// university-progress.test.ts. The skip prints its reason.
//
// FUTURE: these member notes are the input corpus for a planned "smart pattern
// recognition" feature ported from the Optimize Me / architect app. Not built
// yet — this test only covers the persistence layer.
// ---------------------------------------------------------------------------

import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Read once at import by the embedding client, so it has to be set before.
vi.hoisted(() => {
  process.env.EMBED_URL = "http://own-index.test";
});

// The portal service imports the magic-link email callback at module load.
// No-op it so nothing touches the network (mirrors university-progress.test.ts).
vi.mock("../services/creditscore-email-callback.js", () => ({
  sendCreditscoreEmail: vi.fn(async () => undefined),
}));

// /stripe-portal pulls universityStripeKey at import; none of these tests hit
// it, but the route module imports it, so mock the surface.
vi.mock("../services/stripe-client.js", () => ({
  stripeRequest: vi.fn(),
  stripeConfigured: () => false,
  universityStripeKey: () => "rk_test_university",
}));

import {
  createDb,
  customerAccounts,
  universityMembers,
  universityNotes,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./helpers/embedded-postgres-no-pgvector.js";
import { portalRoutes } from "../routes/portal.js";
import { errorHandler } from "../middleware/index.js";
import {
  issueSession,
  noteTitle,
  PORTAL_SESSION_COOKIE,
  STANDALONE_LESSON_SLUG,
} from "../services/customer-portal.js";
import { useLocalServer } from "./helpers/supertest-server.js";

const PORTAL_SECRET = "test-test-test-test-test-test-test-test-secret"; // >= 32 chars
// Browsers send an Origin header on every unsafe (non-GET) request; the portal
// CSRF guard (middleware/portal-csrf.ts) fail-closes without a trusted one.
// Must match the PORTAL_BASE_URL this suite sets in beforeAll.
const TRUSTED_ORIGIN = "https://app.test.local";
const MEMBER_EMAIL = "member@notes.test";
const NONMEMBER_EMAIL = "nonmember@notes.test";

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
    `Skipping university notes integration test (embedded Postgres unavailable): ${
      support.reason ?? "unsupported"
    }`,
  );
} else if (dbMode === "noPgvector") {
  console.warn(
    `university notes integration test: pgvector unavailable — running against ` +
      `real Postgres with the vector(N)→text migration shim. Reason: ${
        support.reason ?? "unknown"
      }`,
  );
}

describe("noteTitle", () => {
  const lesson = (body: string, title: string | null = null) =>
    noteTitle({ lessonSlug: "coherence-101", title, body });

  it("uses a short first line as it stands", () => {
    expect(lesson("  Breathe out\tfirst.  \r\nThen pick up.")).toBe(
      "Breathe out first.",
    );
  });

  it("cuts a long first line after the last whole word that fits", () => {
    const fits = `${"x".repeat(20)} ${"y".repeat(27)}`; // exactly 48 characters
    expect(lesson(fits)).toBe(fits);
    expect(lesson(`${fits} z`)).toBe(`${fits}…`);
    expect(lesson(`${fits}z`)).toBe(`${"x".repeat(20)}…`);
  });

  it("cuts one very long word, and never through an emoji", () => {
    expect(lesson("a".repeat(300))).toBe(`${"a".repeat(48)}…`);
    expect(lesson("🌱".repeat(60))).toBe(`${"🌱".repeat(48)}…`);
  });

  it("gives an empty note no title", () => {
    expect(lesson("")).toBeNull();
    expect(lesson(" \n ")).toBeNull();
  });
});

describeDb("university notes endpoints (integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let cleanup: (() => Promise<void>) | null = null;
  let app!: express.Express;
  const local = useLocalServer();
  let memberAccountId!: string;
  let nonMemberAccountId!: string;

  beforeAll(async () => {
    process.env.PORTAL_SESSION_SECRET = PORTAL_SECRET;
    process.env.PORTAL_BASE_URL = TRUSTED_ORIGIN;
    process.env.NODE_ENV = "development"; // skip Secure cookie attribute
    process.env.PORTAL_COOKIE_DOMAIN = "";

    if (dbMode === "fullChain") {
      const tempDb = await startEmbeddedPostgresTestDatabase("university-notes-");
      db = createDb(tempDb.connectionString);
      cleanup = tempDb.cleanup;
    } else {
      const tempDb = await startNoPgvectorTestDatabase(
        "university-notes-novec-",
      );
      db = tempDb.db;
      cleanup = tempDb.cleanup;
    }

    // Seed two customer_accounts: one University member, one non-member.
    const [member] = await db
      .insert(customerAccounts)
      .values({ email: MEMBER_EMAIL })
      .returning();
    memberAccountId = member.id;
    const [nonMember] = await db
      .insert(customerAccounts)
      .values({ email: NONMEMBER_EMAIL })
      .returning();
    nonMemberAccountId = nonMember.id;

    // The member is a real University member row (active).
    await db.insert(universityMembers).values({
      accountId: memberAccountId,
      email: MEMBER_EMAIL,
      status: "active",
      joinedAt: new Date(),
    });

    app = express();
    app.use(express.json());
    app.use("/api/portal", portalRoutes(db));
    app.use(errorHandler);
  }, 60_000);

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await db.delete(universityNotes);
  });

  afterAll(async () => {
    await cleanup?.();
  });

  function memberCookie(): string {
    return `${PORTAL_SESSION_COOKIE}=${issueSession(memberAccountId)}`;
  }
  function nonMemberCookie(): string {
    return `${PORTAL_SESSION_COOKIE}=${issueSession(nonMemberAccountId)}`;
  }

  it("401 without a session cookie", async () => {
    const res = await request(local.via(app)).get("/api/portal/university/notes");
    expect(res.status).toBe(401);
  });

  it("403 for a logged-in NON-member on GET / POST / DELETE (membership gate)", async () => {
    const get = await request(local.via(app))
      .get("/api/portal/university/notes")
      .set("Cookie", nonMemberCookie());
    expect(get.status).toBe(403);

    const post = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", nonMemberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway", body: "x" });
    expect(post.status).toBe(403);

    const del = await request(local.via(app))
      .delete("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", nonMemberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway" });
    expect(del.status).toBe(403);

    // Nothing written.
    const rows = await db.select().from(universityNotes);
    expect(rows).toHaveLength(0);
  });

  it("400 on missing lessonSlug or noteKey", async () => {
    const noLesson = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ noteKey: "takeaway", body: "x" });
    expect(noLesson.status).toBe(400);

    const noKey = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", body: "x" });
    expect(noKey.status).toBe(400);
  });

  it("POST saves a note and returns it", async () => {
    const res = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({
        lessonSlug: "coherence-101",
        noteKey: "takeaway",
        body: "stay coherent",
      });
    expect(res.status).toBe(200);
    expect(res.body.note.lessonSlug).toBe("coherence-101");
    expect(res.body.note.noteKey).toBe("takeaway");
    expect(res.body.note.body).toBe("stay coherent");
    expect(typeof res.body.note.updatedAt).toBe("string");

    const rows = await db.select().from(universityNotes);
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe(MEMBER_EMAIL);
    expect(rows[0].accountId).toBe(memberAccountId);
    expect(rows[0].body).toBe("stay coherent");
  });

  it("SAME (lesson, noteKey) re-POST is idempotent: no duplicate row, body updated", async () => {
    const first = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway", body: "first" });
    expect(first.status).toBe(200);
    const firstUpdatedAt = first.body.note.updatedAt;

    const second = await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway", body: "second" });
    expect(second.status).toBe(200);
    expect(second.body.note.body).toBe("second");

    const rows = await db.select().from(universityNotes);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe("second");
    // updated_at bumped (>= the first write; not strictly greater on a fast clock).
    expect(
      new Date(second.body.note.updatedAt).getTime(),
    ).toBeGreaterThanOrEqual(new Date(firstUpdatedAt).getTime());
  });

  it("GET returns the member's notes, newest first, and filters by lesson", async () => {
    await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway", body: "a" });
    await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "question", body: "b" });
    await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-102", noteKey: "takeaway", body: "c" });

    const all = await request(local.via(app))
      .get("/api/portal/university/notes")
      .set("Cookie", memberCookie());
    expect(all.status).toBe(200);
    expect(Array.isArray(all.body.notes)).toBe(true);
    expect(all.body.notes).toHaveLength(3);
    // Newest first → the last write (coherence-102) is first.
    expect(all.body.notes[0].lessonSlug).toBe("coherence-102");
    expect(all.body.notes[0]).toHaveProperty("noteKey");
    expect(all.body.notes[0]).toHaveProperty("body");
    expect(all.body.notes[0]).toHaveProperty("updatedAt");

    const filtered = await request(local.via(app))
      .get("/api/portal/university/notes?lessonSlug=coherence-101")
      .set("Cookie", memberCookie());
    expect(filtered.status).toBe(200);
    expect(filtered.body.notes).toHaveLength(2);
    expect(
      filtered.body.notes.every(
        (n: { lessonSlug: string }) => n.lessonSlug === "coherence-101",
      ),
    ).toBe(true);
  });

  it("DELETE removes a note", async () => {
    await request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway", body: "a" });

    const del = await request(local.via(app))
      .delete("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send({ lessonSlug: "coherence-101", noteKey: "takeaway" });
    expect(del.status).toBe(200);
    expect(del.body.ok).toBe(true);

    const rows = await db.select().from(universityNotes);
    expect(rows).toHaveLength(0);
  });

  const LONG_NOTE =
    "I noticed that I hold my breath whenever the phone rings at work.";

  function saveNote(note: {
    lessonSlug: string;
    noteKey: string;
    body: string;
    title?: string;
  }) {
    return request(local.via(app))
      .post("/api/portal/university/notes")
      .set("Origin", TRUSTED_ORIGIN)
      .set("Cookie", memberCookie())
      .send(note);
  }

  function listNotes() {
    return request(local.via(app))
      .get("/api/portal/university/notes")
      .set("Cookie", memberCookie());
  }

  it("saving a note sends its text to our own index server and nowhere else", async () => {
    // Keys are set, as on a server where a model service is configured.
    vi.stubEnv("UNIVERSITY_OLLAMA_API_KEY", "test-key");
    vi.stubEnv("OLLAMA_API_KEY", "test-key");
    const hosts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        hosts.push(new URL(url instanceof Request ? url.url : url).host);
        return new Response("no", { status: 422 });
      }),
    );

    const res = await saveNote({
      lessonSlug: "coherence-101",
      noteKey: "takeaway",
      body: LONG_NOTE,
    });
    expect(res.status).toBe(200);

    // The index call runs after the reply; it is the last thing a save starts.
    await vi.waitFor(() => expect(hosts).toContain("own-index.test"));
    expect(hosts).toEqual(["own-index.test"]);
  });

  it("a lesson note gets its title from its own first words, and nothing is stored", async () => {
    const saved = await saveNote({
      lessonSlug: "coherence-101",
      noteKey: "takeaway",
      body: LONG_NOTE,
    });
    const title = "I noticed that I hold my breath whenever the…";
    expect(saved.body.note.title).toBe(title);
    expect((await listNotes()).body.notes[0].title).toBe(title);

    // Lesson notes save themselves mid-sentence, so the title must follow the text.
    await saveNote({
      lessonSlug: "coherence-101",
      noteKey: "takeaway",
      body: "Breathe out first.",
    });
    expect((await listNotes()).body.notes[0].title).toBe("Breathe out first.");

    const rows = await db.select().from(universityNotes);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBeNull();
  });

  it("a free note keeps its title box for the member", async () => {
    const free = {
      lessonSlug: STANDALONE_LESSON_SLUG,
      noteKey: "n1",
      body: LONG_NOTE,
    };
    expect((await saveNote(free)).body.note.title).toBeNull();
    expect((await listNotes()).body.notes[0].title).toBeNull();

    const named = await saveNote({ ...free, title: "Phone calls" });
    expect(named.body.note.title).toBe("Phone calls");
  });

  it("a title that is already stored always wins", async () => {
    await db.insert(universityNotes).values({
      accountId: memberAccountId,
      email: MEMBER_EMAIL,
      lessonSlug: "coherence-101",
      noteKey: "takeaway",
      body: LONG_NOTE,
      title: "Holding my breath",
      tags: ["fear"],
    });
    const [note] = (await listNotes()).body.notes;
    expect(note.title).toBe("Holding my breath");
    expect(note.tags).toEqual(["fear"]);
  });
});
