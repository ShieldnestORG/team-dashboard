import type { Partner } from "../api/partners";

// The four fields that decide how a partner appears on the public partners
// site (partners.coherencedaddy.com): shown only when `featured` is on (and
// status is active or trial), in `featuredOrder`, with `tagline` and
// `logoUrl`. Saved through PUT /api/partners/:slug, which re-runs onboarding
// only when `website` changes, so the update below never carries `website`.
//
// Onboarding runs in the background after a partner is created (or its
// website changes) and then writes `tagline` (server/src/services/
// partner-onboarding.ts, step 7). So the card sends only the fields the
// person changed, compared with the values it was filled from (`base`), and
// refills untouched fields when the partner row changes. A save can then
// never wipe a value written after the card opened.

export type PartnerListingFields = Pick<Partner, "featured" | "featuredOrder" | "tagline" | "logoUrl">;

export interface PartnerListingFormState {
  featured: boolean;
  featuredOrder: string;
  tagline: string;
  logoUrl: string;
}

export type PartnerListingResult =
  | { ok: true; update: Partial<PartnerListingFields> }
  | { ok: false; field: keyof PartnerListingFormState; error: string };

const LISTING_KEYS = ["featured", "featuredOrder", "tagline", "logoUrl"] as const;

// `featured_order` is a Postgres `integer` column (packages/db/src/schema/
// partners.ts): a larger number makes the database write fail.
export const FEATURED_ORDER_MAX = 2147483647;

// Changed means changed after trimming: spaces typed around a value are not an edit.
function sameValue(a: string | boolean, b: string | boolean): boolean {
  return typeof a === "string" && typeof b === "string" ? a.trim() === b.trim() : a === b;
}

export function listingFormFromPartner(p: PartnerListingFields): PartnerListingFormState {
  return {
    featured: p.featured,
    featuredOrder: p.featuredOrder != null ? String(p.featuredOrder) : "",
    tagline: p.tagline ?? "",
    logoUrl: p.logoUrl ?? "",
  };
}

export function listingUpdateFromForm(
  f: PartnerListingFormState,
  base: PartnerListingFormState,
): PartnerListingResult {
  const changed = (key: keyof PartnerListingFormState) => !sameValue(f[key], base[key]);
  const update: Partial<PartnerListingFields> = {};

  if (changed("featured")) update.featured = f.featured;

  if (changed("featuredOrder")) {
    const orderText = f.featuredOrder.trim();
    let featuredOrder: number | null = null;
    if (orderText) {
      if (!/^\d+$/.test(orderText) || Number(orderText) < 1 || Number(orderText) > FEATURED_ORDER_MAX) {
        return {
          ok: false,
          field: "featuredOrder",
          error: `Featured order must be a whole number from 1 to ${FEATURED_ORDER_MAX}.`,
        };
      }
      featuredOrder = Number(orderText);
    }
    update.featuredOrder = featuredOrder;
  }

  if (changed("logoUrl")) {
    const logoUrl = f.logoUrl.trim();
    if (logoUrl) {
      let protocol = "";
      try {
        protocol = new URL(logoUrl).protocol;
      } catch {
        protocol = "";
      }
      if (protocol !== "http:" && protocol !== "https:") {
        return { ok: false, field: "logoUrl", error: "Logo address must start with https:// or http://." };
      }
    }
    update.logoUrl = logoUrl || null;
  }

  if (changed("tagline")) update.tagline = f.tagline.trim() || null;

  return { ok: true, update };
}

// The partner row changed under an open card (a save landed, or onboarding
// finished): every field the person has not changed takes the new stored
// value; the person's own edits stay.
export function refillListingForm(
  form: PartnerListingFormState,
  oldBase: PartnerListingFormState,
  newBase: PartnerListingFormState,
): PartnerListingFormState {
  const next = { ...form };
  for (const key of LISTING_KEYS) {
    if (sameValue(form[key], oldBase[key])) (next as Record<string, string | boolean>)[key] = newBase[key];
  }
  return next;
}

export function sameListingForm(a: PartnerListingFormState, b: PartnerListingFormState): boolean {
  return LISTING_KEYS.every((key) => a[key] === b[key]);
}
