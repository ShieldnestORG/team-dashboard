// ---------------------------------------------------------------------------
// scripts/predeploy.sh refuses a Neon DATABASE_URL before it migrates.
//
// Production's database moved from Neon to VPS4 (2026-11); migrating the
// retired Neon copy would leave production untouched while saying "done".
// Host names are case-insensitive, so an upper-case Neon host must be refused
// too (review of 2026-12-13: it got past the guard and reached migrate).
//
// Runs the real script with fake `dig` and `pnpm` first on PATH: no network,
// no migration. The fake pnpm records that it was called.
// ---------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/predeploy.sh",
);

let dir = "";
let marker = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "predeploy-guard-"));
  marker = path.join(dir, "pnpm-called");
  fs.writeFileSync(path.join(dir, "dig"), "#!/usr/bin/env bash\necho 31.220.61.14\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, "pnpm"),
    `#!/usr/bin/env bash\necho "$@" >> "${marker}"\necho "migrations applied"\n`,
    { mode: 0o755 },
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function runPredeploy(databaseUrl: string) {
  return spawnSync("bash", [SCRIPT], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, DATABASE_URL: databaseUrl },
    encoding: "utf8",
  });
}

describe("predeploy.sh Neon guard", () => {
  it("refuses a lower-case Neon host before migrate", () => {
    const r = runPredeploy("postgres://u:s3cretpw@ep-quiet-sun-123.us-east-2.aws.neon.tech/db?sslmode=require");
    expect(r.status).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(r.stdout).toContain("points at Neon");
    expect(r.stdout + r.stderr).not.toContain("s3cretpw");
  });

  it("refuses an upper-case Neon host before migrate", () => {
    const r = runPredeploy("postgres://u:s3cretpw@EP-QUIET-SUN-123.US-EAST-2.AWS.NEON.TECH/db?sslmode=require");
    expect(r.status).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(r.stdout).toContain("points at Neon");
    expect(r.stdout + r.stderr).not.toContain("s3cretpw");
  });

  it("refuses a mixed-case Neon host before migrate", () => {
    const r = runPredeploy("postgres://u:s3cretpw@ep-quiet-sun-123.us-east-2.aws.Neon.Tech/db");
    expect(r.status).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("control: a tunnel URL to VPS4 goes on to migrate", () => {
    const r = runPredeploy("postgres://td_app:s3cretpw@127.0.0.1:15432/teamdashboard");
    expect(r.status).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toContain("db:migrate");
  });
});
