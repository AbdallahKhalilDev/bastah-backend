const mongoose = require("mongoose");
const { z } = require("zod");
const Product = require("../models/Product");
const Image = require("../models/Image");
const parsePagination = require("../utils/pagination");
const homeQueries = require("../utils/homeQueries");
const { productSearchPage } = require("../utils/searchQueries");
const { checkCategory } = require("../utils/shopRules");
const { DEFAULT_PRODUCT_IMAGE } = require("../utils/productImages");
const {
  PHOTO_REQUIRED,
  processImage,
  uploadedImageUrl,
  deleteUploadedImage,
} = require("../utils/images");

// --- Input validation ---------------------------------------------------
// The product field rules live in utils/productRules.js, shared by create and
// edit, so a product can't be valid in one and invalid in the other. They are
// WHITELISTS: zod drops any key it doesn't know, so a client can't set things
// it shouldn't.
// imageUrl is deliberately NOT in them: product images are files we manage on
// the server, so a new product gets the placeholder (the schema default) and
// `npm run seed:product-images` links its real photo later. If a client sends
// imageUrl anyway, zod strips it like any other unknown key.
const {
  VISIBLE_PRODUCT,
  createProductSchema,
  updateProductSchema,
  checkCanEditProduct,
  mayAddFirstPhoto,
  findSameNameProduct,
  productExistsProblem,
} = require("../utils/productRules");

// The body for the admin-only "feature / un-feature" route. It's a single
// required boolean: `true` promotes the product to the Home page, `false` removes
// it. We take an EXPLICIT value (rather than blindly toggling) so the call is
// idempotent — sending { isFeatured: true } twice leaves the product featured,
// with no surprise flip.
const setFeaturedSchema = z.object({
  isFeatured: z.boolean(),
});

// POST /api/products
// Protected: only a logged-in seller or admin reaches here (auth + requireRole
// run first, in the route). Creates a canonical catalog product that any shop
// can later attach a price to via a Listing.
async function createProduct(req, res, next) {
  // 1. Validate the body against the whitelist. safeParse doesn't throw — it
  //    returns success/error so we can craft our own readable 400 from the
  //    first problem it found.
  const result = createProductSchema.safeParse(req.body);
  if (!result.success) {
    const message = result.error.issues[0].message;
    return next({ status: 400, message });
  }
  const data = result.data;

  // 2. category must point at a real Category: a well-formed id (else Mongoose
  //    would throw a CastError) of one that exists. It arrives in the request
  //    BODY, so a bad one is the caller's mistake → 400. The same shared check
  //    the shops use.
  const categoryProblem = await checkCategory(data.category);
  if (categoryProblem) {
    return next({ status: 400, message: categoryProblem });
  }

  // 3. One product per name: if a visible product already has this English or
  //    Arabic name, refuse with 409 and show it, so the seller adds THAT one to
  //    their shop instead of making a copy (rules in utils/productRules.js).
  const sameName = await findSameNameProduct({ name: data.name, nameAr: data.nameAr });
  if (sameName) {
    return next(productExistsProblem(sameName));
  }

  // 4. Create the product. Only whitelisted keys are in `data`, so nothing
  //    unexpected can slip into the document. The creator comes from the
  //    verified token, never from the body: it decides who may edit it later.
  const product = await Product.create({ ...data, createdBy: req.user.id });

  // 5. Populate the category before replying, so the response shows the full
  //    category document (name, nameAr…) instead of just its id — handy when
  //    testing, and what the frontend wants anyway. Then respond 201 (Created).
  await product.populate("category");
  res.status(201).json({ product });
}

// GET /api/products
// Public. Returns the catalog, newest first, in PAGES. A catalog can grow to
// thousands of items, so we never send them all at once — the caller asks for a
// "page" of a given "limit" size, and we also tell them the grand `total` so a
// frontend can show "page 1 of N".
async function listProducts(req, res, next) {
  // Turn ?page / ?limit into trustworthy numbers (+ the skip offset).
  const { page, limit, skip } = parsePagination(req.query);

  // countDocuments is a separate, cheap query that returns HOW MANY products
  // match — here, every product that isn't hidden. It's the total across every
  // page, not just this one, so the frontend knows how many pages exist.
  const total = await Product.countDocuments(VISIBLE_PRODUCT);

  // The actual page: sort newest-first, jump over `skip` docs, take `limit`.
  // populate swaps each category id for just its name/nameAr (nothing else).
  // `_id` breaks ties between products created in the same millisecond, so no
  // product is shown twice or skipped across pages (see utils/searchQueries.js).
  const products = await Product.find(VISIBLE_PRODUCT)
    .sort({ createdAt: -1, _id: -1 })
    .skip(skip)
    .limit(limit)
    .populate("category", "name nameAr");

  res.json({ products, page, limit, total });
}

// GET /api/products/:id
// Public. Returns a single product by its id, with its category populated.
// A product an admin hid is a 404, the same answer as one that doesn't exist.
async function getProduct(req, res, next) {
  // 1. Guard the id FIRST (else findById throws a CastError on junk like "abc").
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next({ status: 400, message: "Invalid product id" });
  }

  // 2. Look it up: this id AND not hidden. Matching nothing → 404.
  const product = await Product.findOne({ _id: req.params.id, ...VISIBLE_PRODUCT }).populate(
    "category",
    "name nameAr"
  );
  if (!product) {
    return next({ status: 404, message: "Product not found" });
  }

  res.json({ product });
}

// GET /api/products/search
// Public. Search the catalog by text, optionally filter by category, choose a
// sort, and page the results. Every param is OPTIONAL: with no params it behaves
// just like the browse list. We validate defensively — a bad category id is a
// 400, but an unknown sort value simply falls back to the default (never a crash).
async function searchProducts(req, res, next) {
  const { page, limit, skip } = parsePagination(req.query);

  // The whole search (which products match, ?category=, ?sort=, best match
  // first) lives in productSearchPage, shared with the seller's "add an
  // existing product" search, so the two can never disagree. Approach note:
  // a regex is the simple way to match part of a word as the user types; a
  // MongoDB text index would scale better on a huge catalog but only matches
  // whole words, so regex fits this MVP.
  const result = await productSearchPage(req.query, { skip, limit });
  if (result.problem) {
    return next(result.problem);
  }

  // Same paginated shape as the browse list.
  res.json({ products: result.products, page, limit, total: result.total });
}

// GET /api/products/featured
// Public. The Home page's "featured offers" strip: products an admin has flagged
// (isFeatured: true), newest first, capped by ?limit (default 10). The empty →
// newest fallback lives in the helper, so this handler stays tiny: it never
// returns an empty list while there ARE products in the catalog. This is a small,
// fixed-size list, not a paged one, so we reply with just { products }.
async function getFeaturedProducts(req, res, next) {
  const limit = homeQueries.clampLimit(req.query, 10);
  const products = await homeQueries.getFeaturedProducts({ limit });
  res.json({ products });
}

// GET /api/products/new
// Public. "New arrivals" — the newest products by createdAt. Unlike /featured,
// this one KEEPS full pagination (page/limit/skip + a total count), reusing the
// same parsePagination helper and the same { products, page, limit, total } shape
// as the main browse list, so a frontend can page through everything new.
async function getNewArrivals(req, res, next) {
  const { page, limit, skip } = parsePagination(req.query);
  const total = await Product.countDocuments(VISIBLE_PRODUCT);
  const products = await homeQueries.getNewArrivals({ limit, skip });
  res.json({ products, page, limit, total });
}

// PATCH /api/products/:id/feature
// Admin only (auth + requireRole("admin") run first, in the route). Featuring is
// an EDITORIAL decision — like verifying a shop — so a seller must never be able
// to do it. We keep this on its own admin-gated route instead of adding
// `isFeatured` to the create/update whitelist, which would let any seller flag
// their own product. Body: { isFeatured: true|false }.
async function setFeatured(req, res, next) {
  // 1. Validate the body: exactly one required boolean. safeParse gives us a
  //    readable 400 instead of throwing.
  const result = setFeaturedSchema.safeParse(req.body);
  if (!result.success) {
    const message = result.error.issues[0].message;
    return next({ status: 400, message });
  }
  const data = result.data;

  // 2. Guard the id FIRST (else findById throws a CastError on junk like "abc").
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return next({ status: 400, message: "Invalid product id" });
  }

  // 3. Load the product. A well-formed id matching nothing → 404.
  const product = await Product.findById(req.params.id);
  if (!product) {
    return next({ status: 404, message: "Product not found" });
  }

  // 4. Set the flag to the requested value (not a toggle — idempotent), save, and
  //    return the product with its category populated like the other reads.
  product.isFeatured = data.isFeatured;
  await product.save();
  await product.populate("category", "name nameAr");
  res.json({ product });
}

// PATCH /api/products/:id
// Protected: a logged-in seller or admin (auth + requireRole run first). Edits a
// catalog product's name, Arabic name, description, category or unit.
//
// WHO may edit is the rule in utils/productRules.js: an admin always; the
// seller who created it, only while no other seller's shop sells it.
//   not the creator               → 403
//   the creator, but it's shared  → 403 with code "product_shared", so the
//                                   dashboard can say "ask an admin"
// Same order as editing a shop: find it, check it's yours, then read the body.
async function updateProduct(req, res, next) {
  const { problem, product } = await loadEditableProduct(req);
  if (problem) {
    return next(problem);
  }

  const result = updateProductSchema.safeParse(req.body);
  if (!result.success) {
    const message = result.error.issues[0].message;
    return next({ status: 400, message });
  }
  const data = result.data;

  // Only when a category is sent (checkCategory passes on undefined). Keeping
  // the one it already has is fine, even if an admin hid that category since.
  const categoryProblem = await checkCategory(data.category, product.category);
  if (categoryProblem) {
    return next({ status: 400, message: categoryProblem });
  }

  // A rename must not take another product's name either. Only a name that
  // really CHANGES is checked: an edit form sends every field back, and two
  // products that were duplicates before this rule existed must still be
  // editable. A change of capitals only is checked too, but never clashes
  // with the product itself (it's left out of the search).
  const changedNames = {
    name: data.name !== undefined && data.name !== product.name ? data.name : undefined,
    nameAr: data.nameAr !== undefined && data.nameAr !== product.nameAr ? data.nameAr : undefined,
  };
  const sameName = await findSameNameProduct(changedNames, product._id);
  if (sameName) {
    return next(productExistsProblem(sameName));
  }

  // Only whitelisted keys are in `data`. Old orders are NOT affected by a
  // rename: each order line froze the product's name at checkout.
  Object.assign(product, data);
  await product.save();
  await product.populate("category", "name nameAr");
  res.json({ product });
}

// The first three checks of every product CHANGE (edit, photo upload, photo
// removal), in one place so they always run in the same order:
//   1. the id in the URL is well-formed      → else 400
//   2. the product exists                    → else 404
//   3. this user may change it               → else 403 (the rule lives in
//      checkCanEditProduct: admins always; the creator while no other seller's
//      shop sells it)
// Returns { problem } or { product }. The product comes WITH its creator
// ("+createdBy" asks for the field the schema hides from every other read),
// because the permission check needs it.
//
// `firstPhoto: true` (only the photo upload passes it) also lets in a seller
// who may add the product's FIRST photo (mayAddFirstPhoto, Step 20.5) even
// though the edit rule says no. When neither rule allows it, the reply is the
// edit rule's own 403, so the message stays the familiar one.
async function loadEditableProduct(req, { firstPhoto = false } = {}) {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return { problem: { status: 400, message: "Invalid product id" } };
  }
  const product = await Product.findById(req.params.id).select("+createdBy");
  if (!product) {
    return { problem: { status: 404, message: "Product not found" } };
  }
  const notAllowed = await checkCanEditProduct(product, req.user);
  if (notAllowed && !(firstPhoto && (await mayAddFirstPhoto(product, req.user)))) {
    return { problem: notAllowed };
  }
  return { product };
}

// The 409 for two photo changes on the same product at the same moment.
const IMAGE_CHANGED = {
  status: 409,
  code: "image_changed",
  message: "The photo was just changed by someone else. Refresh and try again",
};

// Switches a product's photo address from the one we READ to `newUrl`, but
// only if nobody changed it in between: the filter includes the address we
// read, so if another upload got there first, nothing matches and we get null
// back (the same idea as the checkout claim in Step 18). Returns the updated
// product, category filled in, or null.
//
// `{ new: true }` = give back the product AFTER the change, not before.
//
// One detail: a product saved before imageUrl had a default has NOTHING
// stored. Mongoose shows it the default in memory, but a filter on the
// default text wouldn't match the missing field. `null` in a filter matches
// both "null" and "not there at all", so for the placeholder we accept either.
async function switchProductImage(product, newUrl) {
  const asRead =
    product.imageUrl === DEFAULT_PRODUCT_IMAGE ? { $in: [DEFAULT_PRODUCT_IMAGE, null] } : product.imageUrl;
  return Product.findOneAndUpdate(
    { _id: product._id, imageUrl: asRead },
    { $set: { imageUrl: newUrl } },
    { new: true }
  ).populate("category", "name nameAr");
}

// POST /api/products/:id/image   (multipart/form-data, the photo in field "image")
// Seller or admin, with the same rule as editing the product (Step 20.4), plus
// the "first photo" rule: any seller who sells it may add the first photo while
// it shows the placeholder (Step 20.5). Before this runs, the route's
// uploadLimiter has counted the attempt, and receivePhoto has read the file
// into memory and refused one over 5 MB. Here:
//   1. the usual checks (id, exists, may change it, or may add the first photo)
//   2. a photo was actually sent                         → else 400 image_required
//   3. check, turn upright, shrink, convert to WebP      → else 400/413
//   4. store it (Image), then point the product at it, unless someone changed
//      the photo meanwhile (→ 409 image_changed, and our new photo is deleted)
//   5. delete the photo it REPLACED, if that was an upload
// Replies { product }, like an edit.
async function uploadProductImage(req, res, next) {
  const { problem, product } = await loadEditableProduct(req, { firstPhoto: true });
  if (problem) {
    return next(problem);
  }
  if (!req.file) {
    return next(PHOTO_REQUIRED);
  }

  const processed = await processImage(req.file.buffer, "product");
  if (processed.problem) {
    return next(processed.problem);
  }

  const image = await Image.create({ ...processed.image, purpose: "product", uploadedBy: req.user.id });
  const updated = await switchProductImage(product, uploadedImageUrl(image._id));
  if (!updated) {
    await Image.deleteOne({ _id: image._id });
    return next(IMAGE_CHANGED);
  }

  await deleteUploadedImage(product.imageUrl);
  res.json({ product: updated });
}

// DELETE /api/products/:id/image
// Same people as above. Puts the product back on the "no photo yet"
// placeholder and deletes its uploaded photo. Already on the placeholder →
// 200 with nothing to do, so pressing "remove" twice is harmless.
//
// A COMMITTED photo (a file in public/images/products/) can be removed too,
// but `npm run seed:product-images` links it again on its next run, because
// the file still matches the product's name. To get rid of one for good,
// delete or rename the file.
async function removeProductImage(req, res, next) {
  const { problem, product } = await loadEditableProduct(req);
  if (problem) {
    return next(problem);
  }

  if (product.imageUrl === DEFAULT_PRODUCT_IMAGE) {
    // Read it again for the reply, without the creator the check needed.
    const unchanged = await Product.findById(product._id).populate("category", "name nameAr");
    return res.json({ product: unchanged });
  }

  const updated = await switchProductImage(product, DEFAULT_PRODUCT_IMAGE);
  if (!updated) {
    return next(IMAGE_CHANGED);
  }

  await deleteUploadedImage(product.imageUrl);
  res.json({ product: updated });
}

module.exports = {
  createProduct,
  listProducts,
  getProduct,
  searchProducts,
  getFeaturedProducts,
  getNewArrivals,
  setFeatured,
  updateProduct,
  uploadProductImage,
  removeProductImage,
};
