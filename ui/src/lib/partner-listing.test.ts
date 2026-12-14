import { describe, expect, it } from "vitest";
import { listingFormFromPartner, listingUpdateFromForm } from "./partner-listing";

// The public partners site shows a partner only when `featured` is on, in
// `featuredOrder`, with its `tagline` and `logoUrl`. Until 2026-12-13 those
// four could only be set by a hand-written PUT; the admin page now edits them
// through the same PUT /api/partners/:slug.

describe("listingFormFromPartner", () => {
  it("fills the form from the stored row", () => {
    expect(
      listingFormFromPartner({ featured: true, featuredOrder: 11, tagline: "Calm rooms", logoUrl: "https://a.test/l.png" }),
    ).toEqual({ featured: true, featuredOrder: "11", tagline: "Calm rooms", logoUrl: "https://a.test/l.png" });
  });

  it("turns empty stored values into empty fields", () => {
    expect(listingFormFromPartner({ featured: false, featuredOrder: null, tagline: null, logoUrl: null })).toEqual({
      featured: false,
      featuredOrder: "",
      tagline: "",
      logoUrl: "",
    });
  });
});

describe("listingUpdateFromForm", () => {
  it("sends exactly the four listing fields (never website, so onboarding is not re-run)", () => {
    const r = listingUpdateFromForm({ featured: true, featuredOrder: " 11 ", tagline: "  Calm rooms ", logoUrl: " https://a.test/l.png " });
    expect(r).toEqual({
      ok: true,
      update: { featured: true, featuredOrder: 11, tagline: "Calm rooms", logoUrl: "https://a.test/l.png" },
    });
    if (r.ok) expect(Object.keys(r.update).sort()).toEqual(["featured", "featuredOrder", "logoUrl", "tagline"]);
  });

  it("clears a field by sending null when it is left empty", () => {
    expect(listingUpdateFromForm({ featured: false, featuredOrder: "", tagline: " ", logoUrl: "" })).toEqual({
      ok: true,
      update: { featured: false, featuredOrder: null, tagline: null, logoUrl: null },
    });
  });

  for (const bad of ["abc", "0", "-1", "1.5", "1e3"]) {
    it(`refuses featured order "${bad}"`, () => {
      const r = listingUpdateFromForm({ featured: true, featuredOrder: bad, tagline: "", logoUrl: "" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe("featuredOrder");
        expect(r.error).toMatch(/whole number/i);
      }
    });
  }

  for (const bad of ["javascript:alert(1)", "data:image/png;base64,AAAA", "logo.png", "ftp://a.test/l.png"]) {
    it(`refuses logo address "${bad}"`, () => {
      const r = listingUpdateFromForm({ featured: false, featuredOrder: "", tagline: "", logoUrl: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe("logoUrl");
        expect(r.error).toMatch(/https?:\/\//);
      }
    });
  }
});
