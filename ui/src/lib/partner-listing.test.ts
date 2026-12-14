import { describe, expect, it } from "vitest";
import { listingFormFromPartner, listingUpdateFromForm, refillListingForm } from "./partner-listing";

// The public partners site shows a partner only when `featured` is on, in
// `featuredOrder`, with its `tagline` and `logoUrl`. Until 2026-12-13 those
// four could only be set by a hand-written PUT; the admin page now edits them
// through the same PUT /api/partners/:slug.
//
// Review of 2026-12-13: the card filled its fields once and always saved all
// four, so a tagline or logo that onboarding wrote after the card opened was
// wiped to null by the next save. The card now sends only the fields the
// person changed, and refills the others when the partner row changes.

const EMPTY = { featured: false, featuredOrder: "", tagline: "", logoUrl: "" };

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
  it("sends the four listing fields when all four changed (never website, so onboarding is not re-run)", () => {
    const r = listingUpdateFromForm(
      { featured: true, featuredOrder: " 11 ", tagline: "  Calm rooms ", logoUrl: " https://a.test/l.png " },
      EMPTY,
    );
    expect(r).toEqual({
      ok: true,
      update: { featured: true, featuredOrder: 11, tagline: "Calm rooms", logoUrl: "https://a.test/l.png" },
    });
    if (r.ok) expect(Object.keys(r.update).sort()).toEqual(["featured", "featuredOrder", "logoUrl", "tagline"]);
  });

  it("clears a field by sending null when the person empties it", () => {
    const base = { featured: true, featuredOrder: "3", tagline: "Old line", logoUrl: "https://a.test/o.png" };
    expect(listingUpdateFromForm({ featured: false, featuredOrder: "", tagline: " ", logoUrl: "" }, base)).toEqual({
      ok: true,
      update: { featured: false, featuredOrder: null, tagline: null, logoUrl: null },
    });
  });

  it("sends only the field the person changed, never the untouched ones", () => {
    // Card opened on a fresh row; the person only ticks "Show".
    const base = listingFormFromPartner({ featured: false, featuredOrder: null, tagline: null, logoUrl: null });
    expect(listingUpdateFromForm({ ...base, featured: true }, base)).toEqual({ ok: true, update: { featured: true } });
  });

  it("treats spaces added around an untouched value as no change", () => {
    const base = { featured: true, featuredOrder: "4", tagline: "Calm rooms", logoUrl: "https://a.test/l.png" };
    expect(
      listingUpdateFromForm({ ...base, featuredOrder: " 4 ", tagline: " Calm rooms ", logoUrl: "https://a.test/l.png " }, base),
    ).toEqual({ ok: true, update: {} });
  });

  it("sends nothing when nothing changed", () => {
    expect(listingUpdateFromForm(EMPTY, EMPTY)).toEqual({ ok: true, update: {} });
  });

  it("does not refuse a stored value the person left alone", () => {
    const base = { featured: false, featuredOrder: "", tagline: "", logoUrl: "logo.png" };
    expect(listingUpdateFromForm({ ...base, featured: true }, base)).toEqual({ ok: true, update: { featured: true } });
  });

  for (const bad of ["abc", "0", "-1", "1.5", "1e3", "2147483648", "99999999999999999999"]) {
    it(`refuses featured order "${bad}"`, () => {
      const r = listingUpdateFromForm({ featured: true, featuredOrder: bad, tagline: "", logoUrl: "" }, EMPTY);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe("featuredOrder");
        expect(r.error).toMatch(/whole number/i);
        expect(r.error).toContain("2147483647");
      }
    });
  }

  it("accepts the largest featured order the database column holds (2147483647)", () => {
    expect(listingUpdateFromForm({ ...EMPTY, featuredOrder: "2147483647" }, EMPTY)).toEqual({
      ok: true,
      update: { featuredOrder: 2147483647 },
    });
  });

  for (const bad of ["javascript:alert(1)", "data:image/png;base64,AAAA", "logo.png", "ftp://a.test/l.png"]) {
    it(`refuses logo address "${bad}"`, () => {
      const r = listingUpdateFromForm({ featured: false, featuredOrder: "", tagline: "", logoUrl: bad }, EMPTY);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe("logoUrl");
        expect(r.error).toMatch(/https?:\/\//);
      }
    });
  }
});

describe("refillListingForm", () => {
  it("takes the new stored value for every field the person has not changed", () => {
    const oldBase = { featured: false, featuredOrder: "", tagline: "", logoUrl: "" };
    const newBase = { featured: false, featuredOrder: "", tagline: "Calm rooms", logoUrl: "https://a.test/l.png" };
    expect(refillListingForm(oldBase, oldBase, newBase)).toEqual(newBase);
  });

  it("keeps the person's own edits", () => {
    const oldBase = { featured: false, featuredOrder: "", tagline: "", logoUrl: "" };
    const form = { ...oldBase, featured: true, tagline: "Mine" };
    const newBase = { featured: false, featuredOrder: "", tagline: "Calm rooms", logoUrl: "https://a.test/l.png" };
    expect(refillListingForm(form, oldBase, newBase)).toEqual({
      featured: true,
      featuredOrder: "",
      tagline: "Mine",
      logoUrl: "https://a.test/l.png",
    });
  });
});
