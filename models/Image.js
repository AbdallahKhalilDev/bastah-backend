const mongoose = require("mongoose");

// ONE uploaded photo (Step 20.4): a product photo or a shop logo.
//
// Why photos live IN THE DATABASE: Render's disk is "ephemeral". It only keeps
// the files that came with the deploy (git), and deletes anything written while
// the server runs, at every restart and redeploy. Photos committed to git can
// stay files (public/images/products/), but a photo a SELLER uploads can't. So
// we store the photo's bytes in MongoDB, and the server sends them back at
// /images/uploads/<this document's id>.webp.
//
// Every photo is shrunk and converted to WebP before it's saved (see
// utils/images.js), so one document holds about 30-80 KB. MongoDB allows up to
// 16 MB per document, so there's no need for GridFS (MongoDB's way of splitting
// big files into pieces).
//
// A product or shop points at its photo by URL (Product.imageUrl,
// Shop.logoUrl); this document doesn't point back. When a photo is replaced or
// removed, the old document is deleted (utils/images.js deleteUploadedImage), so
// photos nobody shows don't pile up.
const imageSchema = new mongoose.Schema(
  {
    // The photo itself: the WebP file's bytes. A Buffer is Node's type for raw
    // binary data; MongoDB stores it as "binary data" (BinData).
    //
    // `select: false`, like Product.createdBy: these bytes are left out of every
    // query unless one asks for them with .select("+data"). Only the route that
    // SENDS a photo needs them, so nothing else ever loads 50 KB by accident.
    data: {
      type: Buffer,
      required: true,
      select: false,
    },
    // Always "image/webp" today. Stored anyway, so the route that sends the
    // photo doesn't have to assume it.
    contentType: {
      type: String,
      required: true,
      default: "image/webp",
    },
    // Size facts about the stored photo, handy for checking storage use.
    bytes: { type: Number, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    // What the photo is for. It decides the size it was shrunk to (800×800 for
    // a product, 400×400 for a shop logo).
    purpose: {
      type: String,
      enum: ["product", "shopLogo"],
      required: true,
    },
    // Who uploaded it, in case an admin ever needs to know.
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model("Image", imageSchema);
