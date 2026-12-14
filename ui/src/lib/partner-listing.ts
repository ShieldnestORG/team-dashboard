import type { Partner } from "../api/partners";

// The four fields that decide how a partner appears on the public partners
// site (partners.coherencedaddy.com): shown only when `featured` is on (and
// status is active or trial), in `featuredOrder`, with `tagline` and
// `logoUrl`. Saved through PUT /api/partners/:slug, which re-runs onboarding
// only when `website` changes, so the update below never carries `website`.

export type PartnerListingFields = Pick<Partner, "featured" | "featuredOrder" | "tagline" | "logoUrl">;

export interface PartnerListingFormState {
  featured: boolean;
  featuredOrder: string;
  tagline: string;
  logoUrl: string;
}

export type PartnerListingResult =
  | { ok: true; update: PartnerListingFields }
  | { ok: false; field: keyof PartnerListingFormState; error: string };

export function listingFormFromPartner(p: PartnerListingFields): PartnerListingFormState {
  return {
    featured: p.featured,
    featuredOrder: p.featuredOrder != null ? String(p.featuredOrder) : "",
    tagline: p.tagline ?? "",
    logoUrl: p.logoUrl ?? "",
  };
}

export function listingUpdateFromForm(f: PartnerListingFormState): PartnerListingResult {
  const orderText = f.featuredOrder.trim();
  let featuredOrder: number | null = null;
  if (orderText) {
    if (!/^\d+$/.test(orderText) || Number(orderText) < 1) {
      return { ok: false, field: "featuredOrder", error: "Featured order must be a whole number from 1 up." };
    }
    featuredOrder = Number(orderText);
  }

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

  const tagline = f.tagline.trim();
  return {
    ok: true,
    update: {
      featured: f.featured,
      featuredOrder,
      tagline: tagline || null,
      logoUrl: logoUrl || null,
    },
  };
}
