// Typed read access to the price catalog (packages/shared/src/pricing-catalog.json).
// The catalog records prices; it does not charge them. Each product's
// `charged_from` says where the charged amount is resolved.
import catalog, { publicCatalog } from "@paperclipai/shared/pricing-catalog";

export interface PricePlan {
  slug: string;
  name: string;
  amount_cents: number;
  interval: "one_time" | "month" | "year";
  limits?: Record<string, number | string>;
}

export interface PriceProduct {
  id: string;
  name: string;
  status: "on_sale" | "grandfathered" | "not_on_sale";
  charged_from: string;
  verified: "live-endpoint" | "repo-code" | "docs-only";
  plans: PricePlan[];
}

export interface PriceCatalog {
  version: number;
  updated: string;
  currency: string;
  products: PriceProduct[];
}

export const priceCatalog = catalog as PriceCatalog;

/** The public cut: no `charged_from`, no `verified`. */
export const publicPriceCatalog = publicCatalog as Omit<PriceCatalog, "products"> & {
  products: Omit<PriceProduct, "charged_from" | "verified">[];
};

export function getProduct(productId: string): PriceProduct | undefined {
  return priceCatalog.products.find((p) => p.id === productId);
}

export function getPlan(productId: string, planSlug: string): PricePlan | undefined {
  return getProduct(productId)?.plans.find((p) => p.slug === planSlug);
}

/** Cents to a dollar string, with decimals only when there are some. */
export function formatAmount(cents: number): string {
  const digits = cents % 100 === 0 ? 0 : 2;
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}
