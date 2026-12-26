#!/usr/bin/env node
// Writes docs/PRICING.md from the price catalog.
//   node scripts/pricing/generate-pricing-doc.mjs           write it
//   node scripts/pricing/generate-pricing-doc.mjs --check   fail if it is stale
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const target = new URL("docs/PRICING.md", root);
const catalog = JSON.parse(
  readFileSync(new URL("packages/shared/src/pricing-catalog.json", root), "utf8"),
);

const amount = (cents) =>
  `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
const INTERVAL = { one_time: "one-time", month: "per month", year: "per year" };
const limits = (l) =>
  Object.entries(l ?? {})
    .map(([key, value]) => `${key.replaceAll("_", " ")}: ${value.toLocaleString("en-US")}`)
    .join("; ");

const lines = [
  "# Prices",
  "",
  "> **Cluster:** pricing · **Tags:** prices, plans, catalog, stripe, generated · **Related:** [Change a price](guides/change-a-price.md), [Ownership](OWNERSHIP.md), [Stripe products](deploy/stripe-products.md)",
  "",
  "**Generated, do not hand-edit.** Source: `packages/shared/src/pricing-catalog.json`.",
  "Rebuild: `node scripts/pricing/generate-pricing-doc.mjs`.",
  "",
  `Currency: ${catalog.currency.toUpperCase()}. Catalog updated ${catalog.updated}.`,
  "The catalog records prices; it does not charge them. \"Charged from\" says where the charged amount is resolved.",
  "\"Checked against\": live-endpoint = the public server, on the catalog date; repo-code = code in a repo only; docs-only = only written text.",
];
for (const product of catalog.products) {
  lines.push(
    "",
    `## ${product.name}`,
    "",
    `- Id: \`${product.id}\``,
    `- Status: ${product.status.replaceAll("_", " ")}`,
    `- Charged from: ${product.charged_from}`,
    `- Checked against: ${product.verified}`,
    "",
    "| Plan | Slug | Price | Billed | Limits |",
    "|---|---|---|---|---|",
    ...product.plans.map(
      (p) =>
        `| ${p.name} | \`${p.slug}\` | ${amount(p.amount_cents)} | ${INTERVAL[p.interval]} | ${limits(p.limits)} |`,
    ),
  );
}
const doc = `${lines.join("\n")}\n`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (current !== doc) {
    console.error("docs/PRICING.md is stale. Run: node scripts/pricing/generate-pricing-doc.mjs");
    process.exit(1);
  }
  console.log("docs/PRICING.md matches the catalog.");
} else {
  writeFileSync(target, doc);
  console.log("Wrote docs/PRICING.md");
}
