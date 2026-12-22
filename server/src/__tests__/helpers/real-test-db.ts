// A real, migrated Postgres for one test file: the full migration chain when
// embedded Postgres has pgvector, else the same .sql files with vector → text
// (the choice blog-publish-health-db.test.ts makes). `support` is null when no
// embedded Postgres can start at all, so the suite can skip and say why.

import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { startNoPgvectorTestDatabase } from "./embedded-postgres-no-pgvector.js";

const support = await getEmbeddedPostgresTestSupport();
const noPgvector = !support.supported && /pgvector|vector/i.test(support.reason ?? "");

export const realDbAvailable = support.supported || noPgvector;
export const realDbSkipReason = support.reason ?? "unsupported";

export async function startRealTestDb(prefix: string): Promise<{
  db: ReturnType<typeof createDb>;
  cleanup: () => Promise<void>;
}> {
  if (support.supported) {
    const testDb = await startEmbeddedPostgresTestDatabase(prefix);
    return { db: createDb(testDb.connectionString), cleanup: testDb.cleanup };
  }
  const testDb = await startNoPgvectorTestDatabase(prefix);
  return { db: testDb.db, cleanup: testDb.cleanup };
}
