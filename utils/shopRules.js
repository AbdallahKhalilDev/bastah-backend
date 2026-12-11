// The ONE description of what a valid shop looks like.
//
// These endpoints accept shop details:
//   POST  /api/shops                  (a seller adds a shop from the dashboard)
//   PATCH /api/shops/:id              (a seller edits their shop)
//   POST  /api/auth/seller/register   (a new seller signs up WITH their first shop)
//   POST  /api/admin/users            (an admin creates a seller + their first shop)
//   POST  /api/admin/users/:id/shops  (an admin adds a shop for a seller)
//   PATCH /api/shops/:shopId/delivery-zones  (only the delivery areas)
// They all build on these rules, so a shop can never be valid in one place and
// invalid in another. Every endpoint that CREATES a shop also accepts its
// delivery areas (Step 20.1); after that, they change only through the last one.
const mongoose = require("mongoose");
const { z } = require("zod");
const Category = require("../models/Category");
const Area = require("../models/Area");
const Shop = require("../models/Shop");

// --- Delivery areas ("zones") -------------------------------------------------
// The ONE description of a shop's list of delivery areas: [{ area, fee }].
// It's used when a shop is CREATED (sign-up, POST /api/shops, both admin
// endpoints) and when its areas are CHANGED later
// (PATCH /api/shops/:shopId/delivery-zones), so a list can never be valid in
// one place and invalid in another.
//
//  - `.max(60)` caps it. A MongoDB document can hold 16MB, but "it fits" is not
//    a design: nobody really delivers to sixty areas, and without a cap a
//    client could post ten thousand zones into one document.
//  - `fee` is required per zone rather than defaulting, so a seller has to say
//    what they charge. 0 is a perfectly good answer meaning "free delivery".
//  - zod reports only the FIRST problem (our house convention everywhere).
const deliveryZonesSchema = z
  .array(
    z.object({
      area: z.string().min(1, "Area is required"),
      fee: z.number().min(0, "Fee cannot be negative"),
    })
  )
  .max(60, "Too many delivery zones");

// The checks zod can't do, because they need the database. Returns an error
// MESSAGE, or null when the list is fine (or wasn't sent: no list = pickup
// only). The same "return the problem" style as checkCategory below. Every
// problem here is the client's bad input, so the caller answers 400, never 404
// (the ids came in the BODY, not the URL).
//
// `currentAreaIds` = the areas the shop ALREADY delivers to (a Set of id
// strings; empty for a new shop). An area an admin has HIDDEN can't be ADDED,
// but a zone the shop already has may stay: the whole list is sent back on
// every save, so refusing it would block every other change.
async function checkDeliveryZones(zones, currentAreaIds = new Set()) {
  if (zones === undefined || zones.length === 0) return null;

  // 1. Every id well-formed, and no area twice. Two shops may both deliver to
  //    Rimal, but ONE shop must not list Rimal twice with two different fees.
  //    That's a rule inside one document, so it can't be a unique index.
  //
  //    We compare ids in their standard form: the same id typed in capital
  //    letters is still the same area.
  const seen = new Set();
  for (const zone of zones) {
    if (!mongoose.Types.ObjectId.isValid(zone.area)) {
      return "Invalid area id";
    }
    const id = new mongoose.Types.ObjectId(zone.area).toString();
    if (seen.has(id)) {
      return "Duplicate delivery zone";
    }
    seen.add(id);
  }

  // 2. Load ALL the areas in ONE query ($in = "any of these ids") instead of
  //    one query per zone (up to 60), and look each one up in a Map.
  const areas = await Area.find({ _id: { $in: [...seen] } }).select("name isActive");
  const areaById = new Map(areas.map((a) => [a._id.toString(), a]));

  for (const id of seen) {
    const area = areaById.get(id);
    if (!area) {
      return "Area not found";
    }
    if (area.isActive === false && !currentAreaIds.has(id)) {
      return `${area.name} is no longer a delivery area`;
    }
  }
  return null;
}

// Field by field. This is a WHITELIST: zod drops any key that isn't listed, so a
// client that sends owner / isVerified / ratingAvg / ratingCount can never get
// them into the database. `owner` always comes from the login token. `logoUrl`
// isn't listed either (since Step 20.6): a logo is set only by uploading one
// (POST /api/shops/:id/logo), so it's always an address we control.
//
// `.trim()` runs first, so "  Abu Ali Store  " becomes "Abu Ali Store" and a name
// of only spaces counts as empty. Every text field has a maximum length, so
// nobody can store a giant text in our database.
//
// `{ error: "..." }` on z.string() is the message for a field that is MISSING
// altogether; the message in .min(1, "...") is for one that is present but empty.
const shopFields = {
  name: z
    .string({ error: "Shop name is required" })
    .trim()
    .min(1, "Shop name is required")
    .max(100, "Shop name is too long (max 100 characters)"),
  phone: z
    .string({ error: "Shop phone is required" })
    .trim()
    .min(1, "Shop phone is required")
    .max(20, "Shop phone is too long (max 20 characters)"),
  area: z.string().trim().max(100, "Area is too long (max 100 characters)").optional(),
  address: z.string().trim().max(200, "Address is too long (max 200 characters)").optional(),
  description: z
    .string()
    .trim()
    .max(1000, "Description is too long (max 1000 characters)")
    .optional(),
  category: z.string().optional(),
};

// POST /api/shops: name and phone required, everything else optional. The owner
// may also choose to create the shop hidden (isActive: false), and may send the
// areas it delivers to right away (left out = pickup only, which is valid).
const createShopSchema = z.object({
  ...shopFields,
  isActive: z.boolean().optional(),
  deliveryZones: deliveryZonesSchema.optional(),
});

// PATCH /api/shops/:id: the same fields, but EVERY one optional, because a PATCH
// changes only what you send. `.partial()` does exactly that. A field that IS sent
// still has to pass its rules, so name/phone can't be blanked out.
//
// `.omit()` takes deliveryZones OUT first: after creation, delivery areas change
// only through their own endpoint (PATCH /api/shops/:shopId/delivery-zones),
// which knows the shop's current areas. Without the omit, this edit endpoint
// would save zones without running checkDeliveryZones at all.
const updateShopSchema = createShopSchema.omit({ deliveryZones: true }).partial();

// Seller sign-up: the shop part of the form. Differences from POST /api/shops:
//  - phone is optional. Left out, the shop uses the seller's own phone, so they
//    don't have to type the same number twice.
//  - no isActive: a brand-new shop always starts visible.
const signupShopSchema = z.object(
  {
    ...shopFields,
    phone: shopFields.phone.optional(),
    deliveryZones: deliveryZonesSchema.optional(),
  },
  { error: "Shop details are required" }
);

// Checks a category id sent by the client. Returns an error MESSAGE when it's
// bad, or null when it's fine (or wasn't sent at all, since category is optional).
// Both problems are the client's bad input, so the caller answers 400.
//
// Only `undefined` means "not sent". An empty string "" IS sent, and is not a
// valid id, so it gets "Invalid category id" (before, it reached the database
// and came back as a 500).
//
// Used for shops AND products (create and edit).
//
// A category an admin has HIDDEN can't be chosen. But `currentId`, the category
// the shop or product ALREADY has (edits only), is always fine to keep, even if
// it's hidden since: a form that sends every field back must not suddenly fail,
// and things already in a hidden category simply keep it.
async function checkCategory(categoryId, currentId = null) {
  if (categoryId === undefined) return null;

  // Check the id is well-formed first, or Mongoose would throw a CastError.
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    return "Invalid category id";
  }

  // Keeping the category it already has: always fine.
  if (currentId && currentId.toString() === categoryId) {
    return null;
  }

  const category = await Category.findById(categoryId).select("isActive");
  if (!category) {
    return "Category not found";
  }
  if (category.isActive === false) {
    return "This category is no longer available";
  }
  return null;
}

// Creates a shop for `ownerId` from a request body, after the same checks every
// time. Returns { problem } (pass it to next()) or { shop }, like createAccount().
//
// Two endpoints add a shop, and both call this, so they can't drift apart:
//   POST /api/shops                  a seller adds a shop; owner = the caller
//   POST /api/admin/users/:id/shops  an admin adds one FOR a seller
// `ownerId` always comes from the server (the token, or the URL the admin
// chose), never from the body: the whitelist drops a body `owner`, so nobody
// can create a shop in someone else's name.
async function createShopFor(ownerId, body) {
  const result = createShopSchema.safeParse(body);
  if (!result.success) {
    return { problem: { status: 400, message: result.error.issues[0].message } };
  }
  const data = result.data;

  const categoryProblem = await checkCategory(data.category);
  if (categoryProblem) {
    return { problem: { status: 400, message: categoryProblem } };
  }

  const zonesProblem = await checkDeliveryZones(data.deliveryZones);
  if (zonesProblem) {
    return { problem: { status: 400, message: zonesProblem } };
  }

  const shop = await Shop.create({ ...data, owner: ownerId });
  await shop.populate(ZONE_POPULATE);
  return { shop };
}

// The ONE description of how a shop's delivery zones are populated for a read
// (each zone's area id → its name). The public shop pages, the seller
// dashboard AND the replies of the endpoints that create a shop use it, so they
// can't show zones in different shapes.
const ZONE_POPULATE = { path: "deliveryZones.area", select: "name nameAr slug" };

module.exports = {
  createShopSchema,
  updateShopSchema,
  signupShopSchema,
  deliveryZonesSchema,
  checkCategory,
  checkDeliveryZones,
  createShopFor,
  ZONE_POPULATE,
};
