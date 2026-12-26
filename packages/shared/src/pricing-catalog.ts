// The one price list: pricing-catalog.json. See docs/guides/change-a-price.md.
import catalog from "./pricing-catalog.json" with { type: "json" };

export default catalog;

// Generated from the file above without the internal fields; this is what the API serves.
export { default as publicCatalog } from "./pricing-catalog.public.json" with { type: "json" };
