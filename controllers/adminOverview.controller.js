// The admin dashboard's OVERVIEW: the site-wide number cards, the report, and
// every review in the marketplace (to spot and remove abusive ones).
//
// Every route here is admin-only. That's enforced ONCE, in
// routes/admin.routes.js (router.use), so these functions don't repeat it.
const mongoose = require("mongoose");
const Review = require("../models/Review");
const Shop = require("../models/Shop");
const parsePagination = require("../utils/pagination");
const searchPattern = require("../utils/searchPattern");
const { getOrderStats, getListingStats, getSiteCounts } = require("../utils/statsQueries");
const { shopFilter } = require("../utils/sellerQueries");
const { parsePeriod, buildOrderReport } = require("../utils/reportQueries");

// GET /api/admin/stats
// The number cards for the whole marketplace:
//   { users, shops, products, reviews, orders, completedValue, topProducts, listings }
//
// orders / completedValue / topProducts / listings come from the SAME functions
// as the seller's GET /api/seller/stats, called with an empty filter {} ("every
// shop") instead of "my shops". So a seller's numbers and the admin's numbers
// are always counted the same way, the same idea as the shared order inbox.
async function getSiteStats(req, res) {
  const [counts, orderStats, listings] = await Promise.all([
    getSiteCounts(),
    getOrderStats({}),
    getListingStats({}),
  ]);

  res.json({ ...counts, ...orderStats, listings });
}

// GET /api/admin/reports?from=YYYY-MM-DD&to=YYYY-MM-DD&shop=<id>
// The report for the whole marketplace, or for ANY one shop with ?shop=. The
// same builder as the seller's report, with the same parts, so for one shop
// an admin sees exactly what that shop's seller sees.
//
// For the whole marketplace it adds `shops`: the top 20 shops of the period by
// the total of their completed orders (the same part as the customer's "where
// I buy" list). With ?shop= that list would just be the one shop, so it's left
// out.
//
// It's about ORDERS only. Accounts, shops and reviews stay on
// GET /api/admin/stats, which counts everything that exists right now.
async function getSiteReport(req, res, next) {
  // For an admin, shopFilter only checks the id is well-formed (400); it
  // doesn't look the shop up. A seller's shops are known to exist, but an
  // admin may type any id, so we check here: an unknown shop → 404.
  const { problem, filter } = await shopFilter(req.user, req.query.shop);
  if (problem) {
    return next(problem);
  }
  let shop = null;
  if (req.query.shop) {
    shop = await Shop.findById(req.query.shop).select("name");
    if (!shop) {
      return next({ status: 404, message: "Shop not found" });
    }
  }
  const parsed = parsePeriod(req.query);
  if (parsed.problem) {
    return next(parsed.problem);
  }

  const extras = shop ? ["deliveryAreas", "customers"] : ["deliveryAreas", "customers", "shops"];
  const report = await buildOrderReport(filter, parsed, extras);

  res.json({ period: parsed.period, shop, generatedAt: new Date(), ...report });
}

// GET /api/admin/reviews
// Every review in the marketplace, newest first, paginated, with the author's
// name AND email (the public review list shows the name only) and the shop's
// name. Removing one is the existing DELETE /api/reviews/:id, which an admin
// may call on any review, and which keeps the shop's rating in sync.
// Admins don't EDIT reviews: the words are shown under the customer's name.
// Optional filters (they combine):
//   ?shop=<id>     one shop's reviews
//   ?rating=1..5   only reviews with that many stars (e.g. the 1-star ones)
//   ?q=text        the comment contains this text
async function listAllReviews(req, res, next) {
  const { page, limit, skip } = parsePagination(req.query);
  const filter = {};

  if (req.query.shop) {
    if (!mongoose.Types.ObjectId.isValid(req.query.shop)) {
      return next({ status: 400, message: "Invalid shop id" });
    }
    filter.shop = req.query.shop;
  }

  if (req.query.rating) {
    // Number("4.5") is 4.5 and Number("abc") is NaN; isInteger rejects both.
    const rating = Number(req.query.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return next({ status: 400, message: "rating must be a whole number from 1 to 5" });
    }
    filter.rating = rating;
  }

  // Same search rule as everywhere (utils/searchPattern.js). null = no search.
  const pattern = searchPattern(String(req.query.q || ""));
  if (pattern) {
    filter.comment = pattern;
  }

  const [reviews, total] = await Promise.all([
    Review.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .populate("author", "name email")
      // isActive, so the screen can show "(closed)" next to the shop.
      .populate("shop", "name isActive"),
    Review.countDocuments(filter),
  ]);

  res.json({ reviews, page, limit, total });
}

module.exports = { getSiteStats, getSiteReport, listAllReviews };
