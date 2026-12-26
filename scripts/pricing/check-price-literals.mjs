#!/usr/bin/env node
// Ratchet for hand-typed prices. Today's ones are recorded in
// price-literals-baseline.json (file + text + count); a new or increased one
// fails. New prices belong in packages/shared/src/pricing-catalog.json.
//   node scripts/pricing/check-price-literals.mjs            check
//   node scripts/pricing/check-price-literals.mjs --update   rewrite the baseline
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baselinePath = fileURLToPath(new URL("price-literals-baseline.json", import.meta.url));

const catalog = JSON.parse(
  readFileSync(join(root, "packages/shared/src/pricing-catalog.json"), "utf8"),
);
const amounts = new Set(
  catalog.products.flatMap((p) => p.plans.map((plan) => plan.amount_cents)).filter((c) => c > 0),
);

const TEXT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|json|html|md|mdx|mmd|txt|ya?ml)$/;
const SKIP_DIR = new Set(["node_modules", "dist", "__tests__", "__mocks__", "fixtures", "migrations"]);
const SKIP_FILE = /\.(test|spec)\.[a-z]+$|\.min\.js$/;
// CHANGELOG.md is dated history: its prices are not copies to keep current.
const SKIP_PATH = new Set(["docs/PRICING.md", "CHANGELOG.md"]);

function walk(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP_DIR.has(entry.name) ? [] : walk(path);
    return TEXT_FILE.test(entry.name) && !SKIP_FILE.test(entry.name) ? [path] : [];
  });
}

const files = [
  ...["server/src", "ui/src", "docs"].flatMap(walk),
  ...readdirSync(root).filter((name) => name.endsWith(".md")),
].filter((path) => !SKIP_PATH.has(path));

// "$49", "$1,188", "$5k", "$49/mo"; "49/mo"; "USD 49", "49 dollars"; a price
// cents field holding 100 or more, whatever the amount (a stale one must not
// drop out after a price change); other cents or price fields holding a
// catalog amount ("DUES_CENTS = 5000").
const DOLLARS = /\$\d[\d,]*(?:\.\d+)?(?:[kKM]\b)?(?:\/(?:mo|month|yr|year)\b)?/g;
const PER_PERIOD = /(?<![$\d.,])\b\d[\d,]*(?:\.\d+)?\/(?:mo|yr)\b/g;
const USD_WORDS = /\bUSD \d[\d,]*(?:\.\d+)?|(?<![$\d.,])\b\d[\d,]*(?:\.\d+)?[ -]dollars?\b/gi;
const PRICE_FIELD = /price\w*cents|defaultcents|amount_?cents/i;
const FIELD = /\b\w*(?:cents|price|amount)\w*["']?\s*[:=]\s*(\d[\d_]*)\b/gi;
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function literals(path) {
  const found = [];
  for (const line of readFileSync(join(root, path), "utf8").split("\n")) {
    for (const [text] of line.matchAll(DOLLARS)) {
      // In code a bare $1..$9 is a regex group or SQL parameter, not money.
      if (CODE_FILE.test(path) && /^\$\d$/.test(text)) continue;
      found.push(text.replace(/,$/, ""));
    }
    for (const [text] of line.matchAll(PER_PERIOD)) found.push(text);
    for (const [text] of line.matchAll(USD_WORDS)) found.push(text);
    for (const [text, value] of line.matchAll(FIELD)) {
      const cents = Number(value.replaceAll("_", ""));
      if (amounts.has(cents) || (PRICE_FIELD.test(text) && cents >= 100)) found.push(text);
    }
  }
  return found;
}

const counts = new Map();
for (const file of files.sort()) {
  for (const text of literals(file)) {
    const key = JSON.stringify([file, text]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
}
const total = [...counts.values()].reduce((sum, n) => sum + n, 0);

if (process.argv.includes("--update")) {
  const rows = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, count]) => {
    const [file, text] = JSON.parse(key);
    return `  ${JSON.stringify({ file, text, count })}`;
  });
  writeFileSync(baselinePath, `[\n${rows.join(",\n")}\n]\n`);
  console.log(`Baseline written: ${total} hand-typed price(s) in ${rows.length} rows.`);
} else {
  const baseline = new Map(
    JSON.parse(readFileSync(baselinePath, "utf8")).map((r) => [
      JSON.stringify([r.file, r.text]),
      r.count,
    ]),
  );
  const added = [...counts].filter(([key, count]) => count > (baseline.get(key) ?? 0));
  for (const [key, count] of added) {
    const [file, text] = JSON.parse(key);
    console.error(`New price literal: ${file}: "${text}" (${baseline.get(key) ?? 0} -> ${count})`);
  }
  console.log(`${total} hand-typed price(s) remain outside the catalog.`);
  if (added.length) {
    console.error(
      "Read the price from the catalog, or (a deliberate new one, e.g. a cost figure in a doc) run with --update and commit the baseline.",
    );
    process.exit(1);
  }
}
