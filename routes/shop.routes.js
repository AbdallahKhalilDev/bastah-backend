const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const auth = require("../middleware/auth");
const requireRole = require("../middleware/requireRole");
const {
  listShops,
  getShop,
  createShop,
  updateShop,
  getTopStores,
  updateDeliveryZones,
  uploadShopLogo,
  removeShopLogo,
} = require("../controllers/shop.controller");
const {
  createListing,
  listShopProducts,
} = require("../controllers/listing.controller");
const {
  createReview,
  listShopReviews,
  getMyReview,
} = require("../controllers/review.controller");
const { listShopOffers } = require("../controllers/offer.controller");
const { receivePhoto } = require("../utils/images");
const { uploadLimiter } = require("../middleware/rateLimit");

const router = express.Router();

// Thin routes: just map the URL to the controller.
// asyncHandler forwards any thrown/rejected error to our central errorHandler.

// Public reads (no auth).
router.get("/", asyncHandler(listShops)); // ?deliversTo= ?owner=
// Home: top stores (best-rated active shops). This literal word MUST be
// registered before "/:id", or Express would treat "top" as a shop id and try to
// look it up (→ 400 "Invalid shop id"). Same route-order rule as /featured.
router.get("/top", asyncHandler(getTopStores));
router.get("/:id", asyncHandler(getShop));
// A shop's product list (its listings, each with the product's details). Public,
// like the other reads. Two-segment path, so it never clashes with GET /:id.
router.get("/:shopId/products", asyncHandler(listShopProducts));
// A shop's reviews, newest first (each with the author's NAME only). Public, and
// another two-segment path that never clashes with GET /:id.
router.get("/:shopId/reviews", asyncHandler(listShopReviews));

// The logged-in customer's own review of this shop, and whether they may write
// one ({ eligible, review }), so the shop page knows which review box to show.
// Customers only. Three segments, so it can't collide with GET /:id or with the
// public GET /:shopId/reviews just above.
router.get(
  "/:shopId/reviews/mine",
  auth,
  requireRole("customer"),
  asyncHandler(getMyReview)
);

// A shop's current offers (switched on, not ended), newest first. Public, and
// two segments again, so no clash with GET /:id.
router.get("/:shopId/offers", asyncHandler(listShopOffers));

// Create a shop. Middleware runs left-to-right BEFORE the controller:
//   auth                   → verifies the token, sets req.user (else 401)
//   requireRole("seller")  → allows only sellers through (else 403)
// Only then does createShop run. SELLERS ONLY: the new shop is owned by the
// caller, so an admin here would end up owning it. Admins add a shop for a
// seller with POST /api/admin/users/:id/shops.
router.post("/", auth, requireRole("seller"), asyncHandler(createShop));

// Update a shop. Same auth + role gate as create. The per-shop ownership rule
// (a seller may edit only their OWN shop) is enforced inside the controller,
// because it needs to load the shop to compare its owner to the caller.
router.patch(
  "/:id",
  auth,
  requireRole("seller", "admin"),
  asyncHandler(updateShop)
);

// Set which areas THIS shop delivers to, and the fee for each. Same auth + role
// gate as editing a shop; the per-shop ownership rule is enforced inside the
// controller. NOTE it REPLACES the whole list rather than merging into it.
// Two-segment path, so it never collides with the one-segment PATCH /:id above.
router.patch(
  "/:shopId/delivery-zones",
  auth,
  requireRole("seller", "admin"),
  asyncHandler(updateDeliveryZones)
);

// Add a listing (a price for a product) to THIS shop. The URL lives under a
// shop, so the route lives here, but the logic is listing logic and lives in
// listing.controller. Same auth + role gate as creating a shop; the per-shop
// ownership rule (a seller may add only to their OWN shop) is enforced inside
// the controller. This two-segment path (/:shopId/listings) never collides with
// the one-segment GET /:id above.
router.post(
  "/:shopId/listings",
  auth,
  requireRole("seller", "admin"),
  asyncHandler(createListing)
);

// Leave a review for THIS shop. Like listings, the URL lives under a shop, so the
// route lives here, but the logic is review logic in review.controller. Only a
// logged-in CUSTOMER may post (auth → requireRole("customer")); the author is
// taken from the token inside the controller. This two-segment path
// (/:shopId/reviews) never collides with the one-segment GET /:id above.
router.post(
  "/:shopId/reviews",
  auth,
  requireRole("customer"),
  asyncHandler(createReview)
);

// The shop's logo (Step 20.6): upload or replace it with POST (a form with the
// logo in a field named "image"), remove it with DELETE. The owner-or-admin
// rule and the lock rule are checked inside the controller, which needs the
// shop loaded. The upload runs the same chain as a product photo:
// auth → requireRole → uploadLimiter (30 an hour per account) → receivePhoto
// (multer, max 5 MB) → the controller.
router.post(
  "/:id/logo",
  auth,
  requireRole("seller", "admin"),
  uploadLimiter,
  receivePhoto,
  asyncHandler(uploadShopLogo)
);
router.delete(
  "/:id/logo",
  auth,
  requireRole("seller", "admin"),
  asyncHandler(removeShopLogo)
);

module.exports = router;
