// Shared query helpers for GLOBAL SEARCH (the "search everything" box).
//
// Why this file exists — the same reason as utils/homeQueries.js: the global
// search is exposed TWO ways at once — bundled (a few of each type, for the
// type-ahead dropdown) AND per-type + paginated (the "see all" results page).
// If each place wrote its own query they could drift apart. So the ONE canonical
// search for each model lives here as a small function, and every endpoint calls
// these. They can never disagree about which fields match or how results sort.
//
// Each function returns { items, total }, so the SAME function serves both modes:
// the bundle asks for a small `limit` at `skip` 0, the "see all" page asks for a
// full page (skip/limit). `total` is the grand count of matches, which the
// dropdown uses to show "See all 42 products".
//
// Matching is REGEX-based (a "contains" match that ignores capitals and Arabic
// spelling variants, built by utils/searchPattern.js), exactly like the product
// search. We deliberately keep that over a MongoDB text index:
// regex matches substrings as the user types, while a text index only matches
// whole words. A text index is a future scaling optimization, not part of this.
//
// Built in slices: PRODUCTS (Slice 1) + SHOPS (Slice 2) + CATEGORIES (Slice 3).
// Step 19 widened WHAT matches (productTextFilter and shopTextFilter below):
// descriptions, category names, what a shop sells, its owner's name, and area
// names in Arabic.

const Product = require("../models/Product");
const Shop = require("../models/Shop");
const Category = require("../models/Category");
const Listing = require("../models/Listing");
const User = require("../models/User");
const Area = require("../models/Area");
const { VISIBLE_PRODUCT } = require("./productRules");
const searchPattern = require("./searchPattern");
const escapeRegex = require("./escapeRegex");
// Reuse the SAME safe public shop projection the Home page uses — one source of
// truth for "which shop fields are safe to expose" (notably: never `owner`, so
// the owner's email/passwordHash can't leak through search results).
const { PUBLIC_SHOP_FIELDS } = require("./homeQueries");

// How many of each group the bundled dropdown returns. Small on purpose — the
// dropdown shows a taste of each type, with a "See all N" link for the rest.
const DROPDOWN_LIMIT = 5;

// The ids of the categories whose English OR Arabic name matches the search.
// Only categories customers can see: a category an admin hid has no products
// to offer through its name (the same rule as "a hidden category can't be
// picked"). A tiny query: there are only a handful of categories.
function matchingCategoryIds(rx) {
  return Category.distinct("_id", { isActive: true, $or: [{ name: rx }, { nameAr: rx }] });
}

// THE text condition of every product search: the global search below AND
// /api/products/search both use it, so they can never disagree about which
// products match. Returns null when there's nothing to search for (no text),
// otherwise a condition to add to a filter.
//
// A product matches when the text appears in:
//   - its English or Arabic NAME,
//   - its DESCRIPTION ("1kg bag of refined sugar"), or
//   - its CATEGORY's name: typing "electronics" or "إلكترونيات" finds every
//     product in Electronics, even though no product name says so.
//
// The category part needs one small lookup first (which categories match?),
// then becomes a plain "category is one of these ids" condition.
async function productTextFilter(q) {
  const rx = searchPattern(q); // null = nothing to search for yet
  if (!rx) return null;

  const categoryIds = await matchingCategoryIds(rx);
  return {
    $or: [
      { name: rx },
      { nameAr: rx },
      { description: rx },
      { category: { $in: categoryIds } },
    ],
  };
}

// Products: matched by productTextFilter above. Sorted A→Z for a predictable
// type-ahead. Category populated down to name/nameAr only, like every other
// product read.
async function searchProducts({ q, limit, skip = 0 }) {
  const textFilter = await productTextFilter(q);
  if (!textFilter) return { items: [], total: 0 };

  // Not hidden (VISIBLE_PRODUCT) AND the text matches: every key of a filter
  // must hold, so the two conditions sit side by side.
  const filter = { ...VISIBLE_PRODUCT, ...textFilter };
  const [items, total] = await Promise.all([
    Product.find(filter)
      // `_id` is the TIE-BREAKER. Two products can share a name, and MongoDB
      // returns tied items in no fixed order, so each page could be cut from a
      // different order: some items would appear twice and others never. `_id`
      // is unique, so with it last there are no ties and the order is the same
      // every time. Every paged list in Bastah ends its sort with `_id`.
      .sort({ name: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .populate("category", "name nameAr"),
    Product.countDocuments(filter),
  ]);
  return { items, total };
}

// The ids of the shops that SELL something in these categories: a grocery
// store with a shelf of phone chargers should come up for "electronics" too.
// Two quick lookups: the visible products in those categories, then the
// shops that list any of them. A hidden product doesn't count, the same as
// everywhere else customers look.
async function shopsSellingIn(categoryIds) {
  if (categoryIds.length === 0) return [];
  const productIds = await Product.distinct("_id", {
    ...VISIBLE_PRODUCT,
    category: { $in: categoryIds },
  });
  return Listing.distinct("shop", { product: { $in: productIds } });
}

// Where a shop IS is free text in English (`area: "Rimal"`), so an Arabic
// search for "الرمال" can't match it directly. The Area list knows both names
// of every area, so we look the search up there, then search the shops for
// those areas' ENGLISH names. "Contains" (not "equals"), so a shop whose area
// says "Al-Rimal" is found too. The area names are all different words
// (Rimal, Nuseirat, Khan Younis...), so this can't mix them up.
//
// All areas count, even one an admin hid: hiding an area stops shops from
// ADDING it as a delivery zone, but a shop can still be located there.
async function matchingAreaPatterns(rx) {
  const names = await Area.distinct("name", { $or: [{ name: rx }, { nameAr: rx }] });
  return names.map((name) => new RegExp(escapeRegex(name), "i"));
}

// THE text condition of the shop search, the shop twin of productTextFilter.
// A shop matches when the text is in:
//   - its NAME or its DESCRIPTION,
//   - its AREA, as written, or through the Area list (Arabic area names),
//   - its CATEGORY's name (the shop is filed under "Electronics"),
//   - the category of something it SELLS (it lists a phone charger),
//   - its OWNER's name. The owner's name is already public on the shop page;
//     their id, email and phone are never searched or shown.
// Every lookup runs at the same time; they're small queries.
async function shopTextFilter(q) {
  const rx = searchPattern(q); // null = nothing to search for yet
  if (!rx) return null;

  const [categoryIds, ownerIds, areaPatterns] = await Promise.all([
    matchingCategoryIds(rx),
    User.distinct("_id", { role: "seller", name: rx }),
    matchingAreaPatterns(rx),
  ]);
  // This one needs the category ids first.
  const sellingShopIds = await shopsSellingIn(categoryIds);

  const conditions = [
    { name: rx },
    { description: rx },
    { area: rx },
    { category: { $in: categoryIds } },
    { _id: { $in: sellingShopIds } },
    { owner: { $in: ownerIds } },
  ];
  // $in also accepts a list of patterns: "area contains any of these".
  if (areaPatterns.length > 0) {
    conditions.push({ area: { $in: areaPatterns } });
  }
  return { $or: conditions };
}

// Shops: matched by shopTextFilter above. Only ACTIVE shops are searchable (a
// hidden shop never appears), mirroring Top Stores and the shop directory.
// Sorted by rating (best-rated match first, ties broken by more reviews — the
// same order as Top Stores), and projected through PUBLIC_SHOP_FIELDS so no
// owner leaks.
// Note: `description` and `owner` are matched by the DB filter but aren't in the
// public projection, so we can FIND a shop by them without exposing them.
async function searchShops({ q, limit, skip = 0 }) {
  const textFilter = await shopTextFilter(q);
  if (!textFilter) return { items: [], total: 0 };

  const filter = { isActive: true, ...textFilter };
  const [items, total] = await Promise.all([
    Shop.find(filter)
      // `_id` last as the tie-breaker (see searchProducts): every new shop starts
      // at rating 0 with 0 reviews, so ties here are the normal case.
      .sort({ ratingAvg: -1, ratingCount: -1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .select(PUBLIC_SHOP_FIELDS)
      .populate("category", "name nameAr"),
    Shop.countDocuments(filter),
  ]);
  return { items, total };
}

// Categories — bilingual name/nameAr, active only (a hidden category never
// appears), sorted A→Z for a predictable dropdown.
async function searchCategories({ q, limit, skip = 0 }) {
  const rx = searchPattern(q); // null = nothing to search for yet
  if (!rx) return { items: [], total: 0 };

  const filter = { isActive: true, $or: [{ name: rx }, { nameAr: rx }] };
  const [items, total] = await Promise.all([
    Category.find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit),
    Category.countDocuments(filter),
  ]);
  return { items, total };
}

module.exports = {
  DROPDOWN_LIMIT,
  productTextFilter,
  searchProducts,
  searchShops,
  searchCategories,
};
