const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const auth = require("../middleware/auth");
const requireRole = require("../middleware/requireRole");
const {
  updateReview,
  deleteReview,
  setReply,
  deleteReply,
} = require("../controllers/review.controller");

const router = express.Router();

// Thin routes: map the URL to the controller.
//
// Note: CREATE lives under the shop (POST /api/shops/:shopId/reviews) because a
// new review needs a shop to attach to. But once a review exists it has its own
// id, so editing and deleting it are addressed directly here at /api/reviews/:id.
//
// Both require only `auth` (any logged-in user) — there's no requireRole here.
// The finer rule (edit = author only; delete = author or admin) needs the review
// document to know its author, so it's enforced INSIDE the controller.
router.patch("/:id", auth, asyncHandler(updateReview));
router.delete("/:id", auth, asyncHandler(deleteReview));

// The shop's reply to a review (Step 19.5). Two segments, so they never collide
// with PATCH /:id or DELETE /:id above.
// Writing: sellers only. Which seller (the reviewed shop's owner) is decided in
// the controller, because it needs the review and its shop loaded first.
router.patch("/:id/reply", auth, requireRole("seller"), asyncHandler(setReply));
// Removing: the owner, or an admin as moderation.
router.delete("/:id/reply", auth, requireRole("seller", "admin"), asyncHandler(deleteReply));

module.exports = router;
