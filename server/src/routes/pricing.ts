import { Router } from "express";
import { publicPriceCatalog } from "../services/price-catalog.js";

// Mounted at /api/pricing. Public and read-only.
export function pricingRoutes(): Router {
  const router = Router();

  // GET /api/pricing/catalog — public
  router.get("/catalog", (_req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    // Same bytes as the committed pricing-catalog.public.json.
    res.type("json").send(`${JSON.stringify(publicPriceCatalog, null, 2)}\n`);
  });

  return router;
}
