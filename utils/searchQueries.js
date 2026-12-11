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
// Step 19 widened WHAT matches (productTextSearch and shopTextSearch below):
// descriptions, category names, what a shop sells, its owner's name, and area
// names in Arabic. It also ranks the results: best match first (rankedPage),
// and splits what was typed into words, matched in any order (combineWords).

const mongoose = require("mongoose");
const Product = require("../models/Product");
const Shop = require("../models/Shop");
const Category = require("../models/Category");
const Listing = require("../models/Listing");
const User = require("../models/User");
const Area = require("../models/Area");
const { VISIBLE_PRODUCT } = require("./productRules");
const searchPattern = require("./searchPattern");
const { searchWords } = searchPattern;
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

// --- Ranking: best match first (Step 19.8) -------------------------------
// Once a search looks at many fields, a plain A→Z order mixes strong and weak
// matches: a product that only MENTIONS "bag" in its description would sit
// next to one CALLED "Bag". So every match gets points, worked out by the
// database while it searches, and the best total comes first. These three tiny
// builders write those point rules in MongoDB's "expression" language:

// "Does this field contain the search?" → true/false. A missing field (a
// product with no description) is treated as "", so it simply doesn't match.
function fieldMatches(field, rx) {
  return { $regexMatch: { input: { $ifNull: [field, ""] }, regex: rx } };
}

// "Is this field one of these ids?" → true/false.
function fieldIn(field, ids) {
  return { $in: [{ $ifNull: [field, null] }, ids] };
}

// n points when the condition holds, else 0.
function points(n, condition) {
  return { $cond: [condition, n, 0] };
}

// Picks ONE PAGE of matches, best match first, then loads it.
//   1. An aggregation (a small pipeline run inside MongoDB) keeps the matches
//      ($match), gives each its points ($addFields), sorts by points and then
//      by `thenSort` for ties ($sort), cuts out the page ($skip/$limit), and
//      returns only the ids.
//   2. `load` turns a plain find() on those ids into EXACTLY the documents the
//      search used to return (same select, same populate), so the reply
//      shape doesn't change and the points are never sent.
//   3. find() gives them back in no particular order, so we put them back in
//      ranked order.
// GOTCHA: aggregate() does NOT turn id text into real ids the way find()
// does. Every id in `filter` must already be a real ObjectId.
async function rankedPage(Model, { filter, score, thenSort, skip, limit, load }) {
  const ranked = await Model.aggregate([
    { $match: filter },
    { $addFields: { _score: score } },
    { $sort: { _score: -1, ...thenSort } },
    { $skip: skip },
    { $limit: limit },
    { $project: { _id: 1 } },
  ]);
  const ids = ranked.map((doc) => doc._id);
  const docs = await load(Model.find({ _id: { $in: ids } }));
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
  return ids.map((id) => byId.get(String(id))).filter(Boolean);
}

// --- Several words (Step 19.9) --------------------------------------------
// What was typed is split into words (searchWords: at most 5, repeats
// dropped). Each word gets its OWN conditions and points (the functions
// below), and then:
//   - a result must match EVERY word ($and), but each word may match a
//     different field: "electronics rimal" = a category word + an area word;
//   - the points of all the words are added up;
//   - with 2+ words, a name holding the WHOLE phrase gets bonus points, so
//     typing a name exactly ("water bottle") puts it above "Bottle for Water".
// With ONE word there's no bonus and no $and, so a one-word search behaves
// exactly as before.
function combineWords(perWord, phraseBonus) {
  const filter = perWord.length === 1 ? perWord[0].filter : { $and: perWord.map((w) => w.filter) };
  const scores = perWord.map((w) => w.score);
  if (perWord.length > 1) scores.push(phraseBonus);
  return { filter, score: scores.length === 1 ? scores[0] : { $add: scores } };
}

// ONE word of a product search: which products it matches, and for how many
// points. A product matches when the word appears in:
//   - its English or Arabic NAME                                     3
//   - its CATEGORY's name ("electronics" finds every product in
//     Electronics, even though no product name says so)              2
//   - its DESCRIPTION ("1kg bag of refined sugar")                   1
// Points add up: a name match that the description repeats beats a bare
// name match.
//
// The category part needs one small lookup first (which categories match?),
// then becomes a plain "category is one of these ids" condition.
async function productWordSearch(rx) {
  const categoryIds = await matchingCategoryIds(rx);
  return {
    filter: {
      $or: [
        { name: rx },
        { nameAr: rx },
        { description: rx },
        { category: { $in: categoryIds } },
      ],
    },
    score: {
      $add: [
        points(3, { $or: [fieldMatches("$name", rx), fieldMatches("$nameAr", rx)] }),
        points(2, fieldIn("$category", categoryIds)),
        points(1, fieldMatches("$description", rx)),
      ],
    },
  };
}

// THE text part of every product search: the global search below AND
// /api/products/search both use it, so they can never disagree about which
// products match or how well. Returns null when there's nothing to search
// for (no text), otherwise:
//   filter → the condition to add to a query (which products match)
//   score  → the points expression for rankedPage (how well)
// Every word's lookups run at the same time.
async function productTextSearch(q) {
  const words = searchWords(q);
  if (words.length === 0) return null;

  const perWord = await Promise.all(words.map(productWordSearch));
  const phrase = searchPattern(q);
  const phraseBonus = points(3, { $or: [fieldMatches("$name", phrase), fieldMatches("$nameAr", phrase)] });
  return combineWords(perWord, phraseBonus);
}

// ONE page of a product search, the way GET /api/products/search answers it.
// That endpoint AND the seller's "add an existing product" search
// (GET /api/seller/products/search, Step 20.2) both call this, so a seller
// sees exactly the products, and the order, that a customer would.
//
// `query` is the request's query string; every part is OPTIONAL:
//   q        → the search words (productTextSearch decides what matches)
//   category → only this category. A real id the caller supplied, so a
//              malformed one is their mistake → { problem } (a 400)
//   sort     → a small whitelist, and an unexpected value never errors:
//                "name"   → A→Z
//                "newest" → newest first
//                anything else ("relevance", nothing, an unknown value) →
//                BEST MATCH when there are search words (ties: newest first),
//                newest first when there aren't (nothing to rank by)
// Every order ends with `_id` as the tie-breaker, so pages never repeat or
// skip a product that shares a name or a creation time.
//
// Returns { problem } or { products, total }, like shopFilter. Hidden products
// (an admin switched them off) are never included.
async function productSearchPage(query, { skip, limit }) {
  // The filter is built up piece by piece: it starts as "every product that
  // isn't hidden", and each param adds another condition.
  const filter = { ...VISIBLE_PRODUCT };

  const text = await productTextSearch(query.q);
  if (text) {
    Object.assign(filter, text.filter);
  }

  if (query.category) {
    if (!mongoose.Types.ObjectId.isValid(query.category)) {
      return { problem: { status: 400, message: "Invalid category id" } };
    }
    // Stored as a REAL ObjectId, not the text from the URL. The best-match
    // sort runs as an aggregation, and aggregations (unlike find) don't
    // convert text to ids: the text would quietly match nothing.
    filter.category = new mongoose.Types.ObjectId(query.category);
  }

  const NEWEST = { createdAt: -1, _id: -1 };
  const withCategory = (q) => q.populate("category", "name nameAr");
  const byFind = (sort) => withCategory(Product.find(filter).sort(sort).skip(skip).limit(limit));

  let productsQuery;
  if (query.sort === "name") {
    productsQuery = byFind({ name: 1, _id: 1 });
  } else if (query.sort === "newest" || !text) {
    productsQuery = byFind(NEWEST);
  } else {
    productsQuery = rankedPage(Product, {
      filter,
      score: text.score,
      thenSort: NEWEST,
      skip,
      limit,
      load: withCategory,
    });
  }

  const [products, total] = await Promise.all([productsQuery, Product.countDocuments(filter)]);
  return { products, total };
}

// Products: matched and scored by productTextSearch above, best match first.
// Equal scores fall back to A→Z, as this search always sorted, so the
// type-ahead stays predictable. Category populated down to name/nameAr only,
// like every other product read.
async function searchProducts({ q, limit, skip = 0 }) {
  const text = await productTextSearch(q);
  if (!text) return { items: [], total: 0 };

  // Not hidden (VISIBLE_PRODUCT) AND the text matches: every key of a filter
  // must hold, so the two conditions sit side by side.
  const filter = { ...VISIBLE_PRODUCT, ...text.filter };
  const [items, total] = await Promise.all([
    rankedPage(Product, {
      filter,
      score: text.score,
      // `_id` is the TIE-BREAKER. Two products can share a name, and MongoDB
      // returns tied items in no fixed order, so each page could be cut from a
      // different order: some items would appear twice and others never. `_id`
      // is unique, so with it last there are no ties and the order is the same
      // every time. Every paged list in Bastah ends its sort with `_id`.
      thenSort: { name: 1, _id: 1 },
      skip,
      limit,
      load: (query) => query.populate("category", "name nameAr"),
    }),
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

// ONE word of a shop search, the shop twin of productWordSearch (same
// { filter, score } answer). A shop matches when the word is in, for these
// points (added up):
//   - its NAME                                                        4
//   - its CATEGORY's name (filed under "Electronics"), OR the
//     category of something it SELLS (it lists a phone charger)       3
//   - its AREA, as written or through the Area list (Arabic names)    2
//   - its OWNER's name. Already public on the shop page; their id,
//     email and phone are never searched or shown                     2
//   - its DESCRIPTION                                                 1
// The shop's own name scores highest (4, not 3 like a product's) because a
// shop has more ways to match: typing a shop's name should always put that
// shop first. The lookups run at the same time; they're small queries.
async function shopWordSearch(rx) {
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

  // The area scores the same whichever way it matched.
  const areaMatches = {
    $or: [fieldMatches("$area", rx), ...areaPatterns.map((p) => fieldMatches("$area", p))],
  };

  return {
    filter: { $or: conditions },
    score: {
      $add: [
        points(4, fieldMatches("$name", rx)),
        points(3, { $or: [fieldIn("$category", categoryIds), fieldIn("$_id", sellingShopIds)] }),
        points(2, areaMatches),
        points(2, fieldIn("$owner", ownerIds)),
        points(1, fieldMatches("$description", rx)),
      ],
    },
  };
}

// THE text part of the shop search, the shop twin of productTextSearch: split
// into words, each word scored by shopWordSearch, combined by combineWords.
// The whole-phrase bonus is the shop's name weight (4).
async function shopTextSearch(q) {
  const words = searchWords(q);
  if (words.length === 0) return null;

  const perWord = await Promise.all(words.map(shopWordSearch));
  const phraseBonus = points(4, fieldMatches("$name", searchPattern(q)));
  return combineWords(perWord, phraseBonus);
}

// Shops: matched and scored by shopTextSearch above. Only ACTIVE shops are
// searchable (a hidden shop never appears), mirroring Top Stores and the shop
// directory. Best match first; equal scores fall back to the best-RATED shop
// (ties broken by more reviews, the same order as Top Stores). Projected
// through PUBLIC_SHOP_FIELDS so no owner leaks.
// Note: `description` and `owner` are matched by the DB filter but aren't in the
// public projection, so we can FIND a shop by them without exposing them.
async function searchShops({ q, limit, skip = 0 }) {
  const text = await shopTextSearch(q);
  if (!text) return { items: [], total: 0 };

  const filter = { isActive: true, ...text.filter };
  const [items, total] = await Promise.all([
    rankedPage(Shop, {
      filter,
      score: text.score,
      // `_id` last as the tie-breaker (see searchProducts): every new shop starts
      // at rating 0 with 0 reviews, so ties here are the normal case.
      thenSort: { ratingAvg: -1, ratingCount: -1, _id: 1 },
      skip,
      limit,
      load: (query) => query.select(PUBLIC_SHOP_FIELDS).populate("category", "name nameAr"),
    }),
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
  productTextSearch,
  productSearchPage,
  rankedPage,
  searchProducts,
  searchShops,
  searchCategories,
};
