#!/usr/bin/env node
// Writes the public cut of the price catalog (what GET /api/pricing/catalog serves).
//   node scripts/pricing/generate-public-catalog.mjs           write it
//   node scripts/pricing/generate-public-catalog.mjs --check   fail if it is stale
import { readFileSync, writeFileSync } from "node:fs";

const src = new URL("../../packages/shared/src/", import.meta.url);
const target = new URL("pricing-catalog.public.json", src);
const { version, updated, currency, products } = JSON.parse(
  readFileSync(new URL("pricing-catalog.json", src), "utf8"),
);

// Allow-list: a new field in the source stays private until it is named here.
const cut = {
  version,
  updated,
  currency,
  products: products.map(({ id, name, status, plans }) => ({
    id,
    name,
    status,
    plans: plans.map(({ slug, name, amount_cents, interval, limits }) => ({
      slug,
      name,
      amount_cents,
      interval,
      limits,
    })),
  })),
};
const json = `${JSON.stringify(cut, null, 2)}\n`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (current !== json) {
    console.error("pricing-catalog.public.json is stale. Run: node scripts/pricing/generate-public-catalog.mjs");
    process.exit(1);
  }
  console.log("pricing-catalog.public.json matches the catalog.");
} else {
  writeFileSync(target, json);
  console.log("Wrote packages/shared/src/pricing-catalog.public.json");
}
