const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const { serveUploadedImage } = require("../controllers/image.controller");

const router = express.Router();

// Uploaded photos (Step 20.4), mounted at /images/uploads in app.js.
// Public, no token: a product's photo is on its public page anyway.
router.get("/:file", asyncHandler(serveUploadedImage));

module.exports = router;
