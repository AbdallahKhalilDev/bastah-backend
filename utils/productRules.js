// The ONE description of a valid product, and of WHO may edit one.
//
// A Product is a SHARED catalog entry ("Sugar 1kg"): every shop that sells
// sugar points its own listing (its price) at the same product. That's what
// makes the price comparison work, and it's why editing a product is
// restricted. Renaming it changes it for EVERY shop that sells it.
//
// The rule (agreed 2026-11-18):
//   - an admin may always edit a product;
//   - the seller who CREATED it may edit it while no OTHER seller's shop sells it
//     (so they can fix a typo right after adding it);
//   - once another seller lists it, it's shared, and only an admin can change it;
//   - a product with no creator stored (made before we recorded it) → admins only.
// A seller's own price and stock are a different thing (the Listing), and they
// can always edit those.
const { z } = require("zod");
const Product = require("../models/Product");
const Listing = require("../models/Listing");
const { getMyShopIds } = require("./sellerQueries");
const { exactPattern } = require("./searchPattern");
const { DEFAULT_PRODUCT_IMAGE } = require("./productImages");

// Field by field. A WHITELIST: anything not listed (imageUrl, isFeatured,
// createdBy…) is dropped by zod, so a client can never set those. The image is
// set only by the image script, featuring only by an admin, and the creator only
// by the server.
const productFields = {
  name: z
    .string({ error: "Name is required" })
    .trim()
    .min(1, "Name is required")
    .max(100, "Name is too long (max 100 characters)"),
  nameAr: z
    .string({ error: "Arabic name is required" })
    .trim()
    .min(1, "Arabic name is required")
    .max(100, "Arabic name is too long (max 100 characters)"),
  description: z
    .string()
    .trim()
    .max(1000, "Description is too long (max 1000 characters)")
    .optional(),
  // Checked against the database by checkCategory() (in shopRules.js).
  category: z.string({ error: "Category is required" }).min(1, "Category is required"),
  unit: z.string().trim().max(30, "Unit is too long (max 30 characters)").optional(),
};

// The ONE filter for "a product customers may see": not hidden by an admin.
// `$ne: false` = "anything except false", which includes products with no
// isActive stored at all (made before hiding existed). { isActive: true } would
// wrongly skip those. Every public product read adds this to its filter, so a
// hidden product disappears from all of them at once.
const VISIBLE_PRODUCT = { isActive: { $ne: false } };

// POST /api/products: name, nameAr and category are required.
const createProductSchema = z.object(productFields);

// PATCH /api/products/:id: every field optional (send only what changes), with
// exactly the same rules for the ones you do send.
const updateProductSchema = z.object(productFields).partial();

const NOT_YOURS = {
  status: 403,
  message: "You can only edit products you added",
};
const SHARED = {
  status: 403,
  code: "product_shared",
  message: "Other shops sell this product. Ask an admin to change it",
};

// May this user edit this product? Returns null (yes) or a problem for next().
// `product` must have been loaded WITH its creator: .select("+createdBy").
async function checkCanEditProduct(product, user) {
  if (user.role === "admin") {
    return null;
  }

  // Not the creator, or nobody recorded → not yours. (createdBy is an ObjectId,
  // the id from the token is a string, so compare as strings.)
  if (!product.createdBy || product.createdBy.toString() !== user.id) {
    return NOT_YOURS;
  }

  // Is it listed by a shop that ISN'T mine? $nin = "not in this list". The
  // seller's OWN shops don't count: listing it in their second shop doesn't make
  // it "shared". Closed shops of other sellers DO count: they still point at it.
  const myShopIds = await getMyShopIds(user.id);
  const shared = await Listing.exists({ product: product._id, shop: { $nin: myShopIds } });
  return shared ? SHARED : null;
}

// The "first photo" rule (Step 20.5, agreed 2026-12-11). Most products have
// no creator on record (they were made before we kept one), so under the edit
// rule only an admin could give them a photo. To fill the catalog faster, a
// SELLER who sells the product (a listing in one of their shops, open or
// closed) may add its FIRST photo while it still shows the "no photo yet"
// placeholder.
//
// Only the first: replacing or removing a real photo changes what every other
// shop shows, so that stays with the edit rule (checkCanEditProduct). The
// upload itself makes sure of it: the save only happens if the product is
// STILL on the placeholder at that moment, so two sellers racing for the first
// photo can't both win, and nobody overwrites a photo that just arrived.
//
// Returns true or false. Used only by the photo UPLOAD, never by edits.
async function mayAddFirstPhoto(product, user) {
  if (user.role !== "seller" || product.imageUrl !== DEFAULT_PRODUCT_IMAGE) {
    return false;
  }
  const myShopIds = await getMyShopIds(user.id);
  const sellsIt = await Listing.exists({ product: product._id, shop: { $in: myShopIds } });
  return Boolean(sellsIt);
}

// For a LIST of products a seller created: which of them are shared already?
// Returns a Set of product id strings. One query for the whole page instead of
// one per product.
//
// NEW CONCEPT: distinct("product", filter) returns each DIFFERENT value of one
// field among the matching documents, once. Here: "the products, out of these,
// that some other seller's shop lists".
async function sharedProductIds(productIds, sellerId) {
  const myShopIds = await getMyShopIds(sellerId);
  const ids = await Listing.distinct("product", {
    product: { $in: productIds },
    shop: { $nin: myShopIds },
  });
  return new Set(ids.map((id) => id.toString()));
}

// --- One product per name (Step 20.3) -----------------------------------------
// Two products called "Sugar 1kg" would split the price comparison in two:
// each copy shows only its own shops' prices, and a customer can't tell the
// copies apart. So a NEW name (on create, or a rename) must not EXACTLY equal
// the English or Arabic name of a product customers can see. "Exactly" uses
// the search's letter rules (exactPattern): capitals, extra spaces, Arabic
// letter variants and vowel marks don't make a name different. A LONGER name
// is fine: "Brown Sugar" next to "Sugar". A product an admin HID doesn't
// count, so hiding a junk product frees its name.
//
// `names` holds only the names to check: { name, nameAr }, either may be left
// out (an edit checks only the names it really changes). `exceptId` is the
// product being edited, so a product never clashes with itself.
//
// Returns null (the names are free) or { field, product }: which name clashed
// ("name" or "nameAr") and the existing product, ready for the 409 reply.
//
// A limit we accept: two requests creating the same new name at the very
// same moment could both pass. Closing that would need a unique index on a
// "cleaned" copy of every name; for a slip that rare, the admin can hide one.
async function findSameNameProduct(names, exceptId = null) {
  const conditions = [];
  const nameRx = names.name === undefined ? null : exactPattern(names.name);
  const nameArRx = names.nameAr === undefined ? null : exactPattern(names.nameAr);
  if (nameRx) conditions.push({ name: nameRx });
  if (nameArRx) conditions.push({ nameAr: nameArRx });
  if (conditions.length === 0) return null;

  const filter = { ...VISIBLE_PRODUCT, $or: conditions };
  if (exceptId) {
    filter._id = { $ne: exceptId };
  }

  // If several match (old duplicates), show the OLDEST: most likely the one
  // shops already sell. _id breaks ties, as in every sort.
  const product = await Product.findOne(filter)
    .sort({ createdAt: 1, _id: 1 })
    .select("name nameAr imageUrl category unit")
    .populate("category", "name nameAr");
  if (!product) return null;

  const field = nameRx && nameRx.test(product.name) ? "name" : "nameAr";
  return { field, product };
}

// The 409 for a name that's taken, as one problem for next(). `details` carries
// the existing product so the app can show its card with "Add this one to your
// shop instead" (the seller search of Step 20.2), rather than a bare error.
function productExistsProblem({ field, product }) {
  const taken = field === "name" ? product.name : product.nameAr;
  return {
    status: 409,
    code: "product_exists",
    message: `"${taken}" is already in the catalog`,
    details: { field, product },
  };
}

module.exports = {
  VISIBLE_PRODUCT,
  createProductSchema,
  updateProductSchema,
  checkCanEditProduct,
  mayAddFirstPhoto,
  sharedProductIds,
  findSameNameProduct,
  productExistsProblem,
};
