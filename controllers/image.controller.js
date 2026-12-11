const mongoose = require("mongoose");
const Image = require("../models/Image");

// GET /images/uploads/<id>.webp
// Public, like the committed photos in /images/products/: a product's photo is
// on its public page anyway. Sends the stored WebP bytes of one uploaded photo
// (Step 20.4).
//
// Not under /api: it answers with a picture, not JSON, and the apps put the
// address straight into an <img> tag (BACKEND_ORIGIN + imageUrl).
async function serveUploadedImage(req, res, next) {
  // The last part of the address must be exactly "<24 hex characters>.webp".
  // Anything else can't be one of our photos: 404, without asking the database.
  const match = /^([0-9a-f]{24})\.webp$/.exec(req.params.file);
  if (!match || !mongoose.Types.ObjectId.isValid(match[1])) {
    return next({ status: 404, message: "Image not found" });
  }

  // "+data": the bytes are left out of every query unless asked for by name
  // (select: false on the model). This is the one place that needs them.
  const image = await Image.findById(match[1]).select("+data contentType");
  if (!image) {
    return next({ status: 404, message: "Image not found" });
  }

  res.set({
    "Content-Type": image.contentType,
    // A year in the browser's cache, and "immutable" = never even ask again.
    // That's safe because the bytes at one address NEVER change: a replaced
    // photo is a NEW document with a NEW id, so a new address. It also saves
    // Render bandwidth and Atlas reads, since a returning visitor's browser
    // doesn't fetch the photo again.
    "Cache-Control": "public, max-age=31536000, immutable",
    // "Believe the Content-Type, don't guess from the bytes." A small safety
    // habit for anything users upload.
    "X-Content-Type-Options": "nosniff",
  });
  res.send(image.data);
}

module.exports = { serveUploadedImage };
