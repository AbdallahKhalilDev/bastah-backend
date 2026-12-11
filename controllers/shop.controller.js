const mongoose = require("mongoose");
const { z } = require("zod");
const Shop = require("../models/Shop");
const Image = require("../models/Image");
const homeQueries = require("../utils/homeQueries");
const {
  PHOTO_REQUIRED,
  processImage,
  uploadedImageUrl,
  deleteUploadedImage,
} = require("../utils/images");

// --- Input validation ---------------------------------------------------
// The rules for a shop's fields (createShopSchema, updateShopSchema) and the
// category check live in utils/shopRules.js. Seller sign-up creates a shop too,
// and with one shared set of rules the two can't drift apart. Both schemas are
// WHITELISTS: owner / isVerified / ratingAvg / ratingCount are silently dropped,
// so they can never reach the database. `owner` comes from the login token.
const {
  updateShopSchema,
  deliveryZonesSchema,
  checkCategory,
  checkDeliveryZones,
  createShopFor,
  ZONE_POPULATE,
} = require("../utils/shopRules");

// The body for SETTING a shop's delivery zones: { zones: [{ area, fee }] }.
// The rules for the list itself (max 60, fee 0 or more) are shared with the
// endpoints that create a shop, in utils/shopRules.js.
const setZonesSchema = z.object({
  zones: deliveryZonesSchema,
});

// GET /api/shops
// Public. Returns every ACTIVE shop, sorted by name.
// Optional filters: ?deliversTo=<areaId>, ?owner=<sellerId> (they combine).
async function listShops(req, res, next) {
  // find({ isActive: true }) hides any shop we've deactivated. When there are no
  // shops yet this simply returns [] — an empty list is a correct, successful
  // answer (status 200), not an error.
  const filter = { isActive: true };

  // Optional ?deliversTo=<areaId> — "only shops that deliver to my area".
  //
  // The dot notation reaches INSIDE the embedded array: it means "any shop with
  // at least one zone whose area is this one". That's served by the multikey
  // index on Shop, so it stays a lookup rather than a scan.
  //
  // We guard the id first, exactly like ?category= does in the product search:
  // an id-shaped query param that's malformed would make MongoDB throw, and a
  // clean 400 is far more useful than a 500.
  if (req.query.deliversTo) {
    if (!mongoose.Types.ObjectId.isValid(req.query.deliversTo)) {
      return next({ status: 400, message: "Invalid area id" });
    }
    filter["deliveryZones.area"] = req.query.deliversTo;
  }

  // Optional ?owner=<sellerId>: "all shops by this seller", the public seller
  // page. The frontend takes the id from a shop page (shop.owner._id).
  //
  // It's only a filter on the list we already show the public, so it reveals
  // nothing new: still OPEN shops only (the isActive filter above stays), and
  // the owner is still populated with their NAME only. The person stays private;
  // the shop is the public profile.
  //
  // An id that owns no open shops (or isn't a seller at all) simply gives [],
  // the same as ?deliversTo= for an area nobody covers.
  if (req.query.owner) {
    if (!mongoose.Types.ObjectId.isValid(req.query.owner)) {
      return next({ status: 400, message: "Invalid seller id" });
    }
    filter.owner = req.query.owner;
  }

  // .populate() swaps a stored reference id for the real document it points at:
  //   - "category" → the full Category (so the client sees its name, not an id)
  //   - "owner", "name" → the owner User, but ONLY their `name` field. This is a
  //     PUBLIC endpoint, so we must never leak the owner's email or passwordHash.
  //     The second argument is a "projection" — the whitelist of fields to send.
  //   - the delivery zones' areas, so a "delivers to your area for ₪5" line can
  //     be drawn without a second request.
  const shops = await Shop.find(filter)
    .sort({ name: 1 })
    .populate("category")
    .populate("owner", "name")
    .populate(ZONE_POPULATE);

  res.json({ shops });
}

// GET /api/shops/:id
// Public. Returns a single ACTIVE shop by its MongoDB id.
async function getShop(req, res, next) {
  // 1. Guard the id FIRST. `:id` comes straight from the URL, so it could be
  //    anything ("abc", "123"...). If it isn't a valid ObjectId, Mongoose's
  //    findById would throw a CastError. We'd rather tell the caller clearly
  //    that the id is malformed (400).
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next({ status: 400, message: "Invalid shop id" });
  }

  // 2. Look it up, populating the same public fields as the list above.
  const shop = await Shop.findById(req.params.id)
    .populate("category")
    .populate("owner", "name")
    .populate(ZONE_POPULATE);

  // 3. Treat "not found" and "hidden" the same way: a 404. A deactivated shop
  //    (isActive === false) must not be reachable by direct link either, so we
  //    don't reveal it exists. (Sellers/admins still edit it by id via PATCH.)
  if (!shop || !shop.isActive) {
    return next({ status: 404, message: "Shop not found" });
  }

  // 4. Success: send the single shop back, wrapped in a named key.
  res.json({ shop });
}

// POST /api/shops
// Protected: SELLERS only (auth + requireRole run first, in the route). Creates
// a shop owned by the caller.
//
// Admins used to be allowed here too, but then the shop was owned by the ADMIN,
// since the owner is always "whoever is calling". An admin adds a shop for a
// seller with POST /api/admin/users/:id/shops instead.
async function createShop(req, res, next) {
  // The checks (whitelist, category) and the save are in createShopFor(), shared
  // with the admin's endpoint. CRITICAL: the owner is the verified caller from
  // the token (req.user.id), never something from the body.
  const { problem, shop } = await createShopFor(req.user.id, req.body);
  if (problem) {
    return next(problem);
  }

  // 201 (Created). owner/category appear here as raw ids; the read endpoints
  // are where we .populate() them into full documents. Only the delivery
  // areas come with their names (createShopFor fills them in).
  res.status(201).json({ shop });
}

// PATCH /api/shops/:id
// Protected: a logged-in seller or admin (auth + requireRole run first). A
// seller may edit ONLY their own shop; an admin may edit ANY shop.
async function updateShop(req, res, next) {
  // 1. Guard the id (else findById would throw a CastError on junk like "abc").
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next({ status: 400, message: "Invalid shop id" });
  }

  // 2. Load the shop. A well-formed id that matches nothing is a 404.
  //    (Unlike the public reads, we do NOT hide inactive shops here — an owner
  //    must be able to find and re-activate a shop they've deactivated.)
  const shop = await Shop.findById(req.params.id);
  if (!shop) {
    return next({ status: 404, message: "Shop not found" });
  }

  // 3. Ownership check. Admins skip it. For a seller, the shop's owner id must
  //    equal their own id (owner is an ObjectId, so .toString() to compare it
  //    to the string id from the token). If not, 403 — they're logged in, but
  //    it isn't their shop.
  if (
    req.user.role !== "admin" &&
    shop.owner.toString() !== req.user.id
  ) {
    return next({ status: 403, message: "Forbidden" });
  }

  // 4. Validate the body against the update whitelist.
  const result = updateShopSchema.safeParse(req.body);
  if (!result.success) {
    const message = result.error.issues[0].message;
    return next({ status: 400, message });
  }
  const data = result.data;

  // 5. If they're changing the category, verify the new one exists (same shared
  //    check as create). Omitting category leaves the current one untouched.
  // (Keeping the category it already has is fine, even if it was hidden since.)
  const categoryProblem = await checkCategory(data.category, shop.category);
  if (categoryProblem) {
    return next({ status: 400, message: categoryProblem });
  }

  // 6. A LOCKED shop (closed by an admin) can't be opened through here, by
  //    anyone. Its other details (name, phone…) can still be edited, and
  //    sending isActive: false is harmless (it's closed already).
  //    - a seller → 403 with code "shop_locked", so the dashboard can show the
  //      admin's reason instead of a plain "forbidden";
  //    - an admin → 409: an admin MAY open it, but through the unlock button
  //      (PATCH /api/admin/shops/:id/lock), so there's one way in and one way
  //      out, and the lock record can never be left behind on an open shop.
  if (shop.lock && data.isActive === true) {
    if (req.user.role === "admin") {
      return next({ status: 409, message: "This shop is locked. Unlock it first" });
    }
    return next({
      status: 403,
      code: "shop_locked",
      message: `This shop was closed by an admin: ${shop.lock.reason}`,
    });
  }

  // 7. Copy the validated fields onto the loaded document, then save. save()
  //    runs the schema's validators and updates the `updatedAt` timestamp.
  //    Because `data` only ever contains whitelisted keys, there's no way for a
  //    forbidden field to slip in here.
  Object.assign(shop, data);
  await shop.save();

  res.json({ shop });
}

// GET /api/shops/top
// Public. The Home page's "top stores" strip: the best-rated ACTIVE shops, capped
// by ?limit (default 10). All the query logic (the two-key sort, the isActive
// filter, and the safe public projection) lives in the shared helper so this
// endpoint and the bundled /api/home can't disagree. We reply with just { shops }
// — a small fixed list, not a paged one.
async function getTopStores(req, res, next) {
  const limit = homeQueries.clampLimit(req.query, 10);
  const shops = await homeQueries.getTopStores({ limit });
  res.json({ shops });
}

// PATCH /api/shops/:shopId/delivery-zones
// Protected: a logged-in seller or admin (auth + requireRole run first). A seller
// may set zones only on their OWN shop; an admin may set them on any shop.
//
// ⚠ THIS REPLACES THE WHOLE LIST — it does not merge. Sending
// `{ "zones": [] }` means "I've stopped delivering". That's the same meaning
// PATCH already has on a cart item ("set this outright"), and it keeps us from
// needing a fifth HTTP verb just for this one endpoint. It's the one genuinely
// surprising thing in this feature, so it's called out in bold in docs/API.md.
//
// Delivery zones live here rather than in updateShopSchema because validating an
// array of objects (each id checked against the Area collection) doesn't belong
// in the general "edit my shop details" endpoint.
async function updateDeliveryZones(req, res, next) {
  // 1. Guard the shop id from the URL.
  if (!mongoose.Types.ObjectId.isValid(req.params.shopId)) {
    return next({ status: 400, message: "Invalid shop id" });
  }

  // 2. Load the shop. A well-formed id matching nothing is a 404. (Like
  //    updateShop, we do NOT hide inactive shops — an owner must still be able
  //    to configure a shop they've temporarily deactivated.)
  const shop = await Shop.findById(req.params.shopId);
  if (!shop) {
    return next({ status: 404, message: "Shop not found" });
  }

  // 3. Ownership. Admins skip it; a seller must own this shop.
  if (req.user.role !== "admin" && shop.owner.toString() !== req.user.id) {
    return next({ status: 403, message: "Forbidden" });
  }

  // 4. Validate the body shape.
  const result = setZonesSchema.safeParse(req.body);
  if (!result.success) {
    const message = result.error.issues[0].message;
    return next({ status: 400, message });
  }
  const data = result.data;

  // 5. Check the areas: every id real, no area twice, and no area an admin has
  //    hidden, unless the shop ALREADY delivers there (it may keep that one).
  //    The checks are shared with the endpoints that create a shop
  //    (checkDeliveryZones in utils/shopRules.js). Every problem is a 400, not
  //    a 404: the ids arrived in the BODY, so a bad one is the caller's mistake.
  //    (An id in the URL PATH matching nothing is the 404 case, step 2 above.)
  const currentAreaIds = new Set(shop.deliveryZones.map((z) => z.area.toString()));
  const zonesProblem = await checkDeliveryZones(data.zones, currentAreaIds);
  if (zonesProblem) {
    return next({ status: 400, message: zonesProblem });
  }

  // 6. Replace the list outright and save.
  shop.deliveryZones = data.zones;
  await shop.save();

  // 7. Return the shop with the zones' areas populated, so the client can render
  //    "Rimal — ₪5" without a second request.
  const populated = await Shop.findById(shop._id)
    .populate("category")
    .populate("owner", "name")
    .populate(ZONE_POPULATE);

  res.json({ shop: populated });
}

// --- The shop's logo (Step 20.6) -----------------------------------------
// The same upload pipeline as product photos (utils/images.js), with the
// shop's own rules: only its OWNER or an admin, and a seller can't put up a new
// logo while an admin has the shop LOCKED.

// The first checks of every logo change: 400 bad id → 404 → 403 not yours.
// Unlike the public reads, a closed or locked shop is still found: its owner
// manages it from the dashboard.
async function loadShopForLogo(req) {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return { problem: { status: 400, message: "Invalid shop id" } };
  }
  const shop = await Shop.findById(req.params.id);
  if (!shop) {
    return { problem: { status: 404, message: "Shop not found" } };
  }
  if (req.user.role !== "admin" && shop.owner.toString() !== req.user.id) {
    return { problem: { status: 403, message: "Forbidden" } };
  }
  return { shop };
}

// Switches the shop's logo from the one we READ to `newUrl` (null = no logo),
// only if nobody changed it in between, exactly like switchProductImage in
// product.controller.js. null in a filter matches both null and "not stored at
// all" (shops made before logoUrl had a default). Returns the updated shop, or
// null when someone else got there first.
//
// The reply leaves out WHICH admin locked the shop, like the seller's own shop
// list (GET /api/seller/shops): the reason is for the seller, the admin's id
// is internal.
async function switchShopLogo(shop, newUrl) {
  return Shop.findOneAndUpdate(
    { _id: shop._id, logoUrl: shop.logoUrl ?? null },
    { $set: { logoUrl: newUrl } },
    { new: true }
  ).select("-lock.lockedBy");
}

const LOGO_CHANGED = {
  status: 409,
  code: "image_changed",
  message: "The logo was just changed by someone else. Refresh and try again",
};

// POST /api/shops/:id/logo   (multipart/form-data, the logo in field "image")
// The shop's owner or an admin. Before this runs, the route's uploadLimiter
// has counted the attempt (the same 30 an hour as product photos: one counter
// per account), and receivePhoto has read the file and refused one over 5 MB.
// Order: 400 id → 404 → 403 not yours → 403 shop_locked → 400 image_required →
// 400/413 not a usable photo → 409 image_changed. Replies { shop }.
async function uploadShopLogo(req, res, next) {
  const { problem, shop } = await loadShopForLogo(req);
  if (problem) {
    return next(problem);
  }

  // A locked shop's SELLER can't put up a new logo: the logo may be the very
  // reason an admin closed the shop. (Same rule and message as a review reply.)
  if (shop.lock && req.user.role !== "admin") {
    return next({
      status: 403,
      code: "shop_locked",
      message: `This shop was closed by an admin: ${shop.lock.reason}`,
    });
  }
  if (!req.file) {
    return next(PHOTO_REQUIRED);
  }

  // 400×400, see-through parts kept (PURPOSES.shopLogo in utils/images.js).
  const processed = await processImage(req.file.buffer, "shopLogo");
  if (processed.problem) {
    return next(processed.problem);
  }

  const image = await Image.create({ ...processed.image, purpose: "shopLogo", uploadedBy: req.user.id });
  const updated = await switchShopLogo(shop, uploadedImageUrl(image._id));
  if (!updated) {
    await Image.deleteOne({ _id: image._id });
    return next(LOGO_CHANGED);
  }

  // The logo it REPLACED, if that was an upload. An old outside address
  // (stored before logos had to be uploaded) is simply dropped.
  await deleteUploadedImage(shop.logoUrl);
  res.json({ shop: updated });
}

// DELETE /api/shops/:id/logo
// The shop's owner or an admin, ALSO while the shop is locked: taking a logo
// down is always allowed. Sets logoUrl back to null and deletes the stored
// logo. No logo already → 200 with nothing to do.
async function removeShopLogo(req, res, next) {
  const { problem, shop } = await loadShopForLogo(req);
  if (problem) {
    return next(problem);
  }

  if (!shop.logoUrl) {
    const unchanged = await Shop.findById(shop._id).select("-lock.lockedBy");
    return res.json({ shop: unchanged });
  }

  const updated = await switchShopLogo(shop, null);
  if (!updated) {
    return next(LOGO_CHANGED);
  }

  await deleteUploadedImage(shop.logoUrl);
  res.json({ shop: updated });
}

module.exports = {
  listShops,
  getShop,
  createShop,
  updateShop,
  getTopStores,
  updateDeliveryZones,
  uploadShopLogo,
  removeShopLogo,
};
