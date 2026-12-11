// Everything about UPLOADED photos (Step 20.4), in ONE place: receiving the
// file, checking it, shrinking and converting it, and the /images/uploads/
// addresses. Product photos use it now; shop logos will use the same code.
//
// Two libraries do the heavy lifting:
//   - multer reads the upload. A photo arrives as multipart/form-data (a "form
//     with a file in it"), which express.json() can't read.
//   - sharp opens the photo, turns it upright, resizes it and saves it as WebP.
//     It's a thin layer over libvips, a fast image library written in C.
const multer = require("multer");
const sharp = require("sharp");
const Image = require("../models/Image");

// Render's free plan has 512 MB of memory for the whole server. These two
// settings make sharp use less of it: no cache of recently opened images (we
// never open the same one twice), and one thread per photo.
sharp.cache(false);
sharp.concurrency(1);

// --- The rules -----------------------------------------------------------

// The biggest file we accept: 5 MB, enough for a normal phone photo. Bigger
// ones are refused while they arrive, before we keep all of them in memory.
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

// The most PIXELS we accept: 50 megapixels (e.g. 8000×6000). A file can be small
// but unpack into a gigantic picture (a "decompression bomb": a 0.5 MB JPEG of
// 9000×9000 black pixels needs about 240 MB of memory to open). We check the
// size the file CLAIMS before opening it, and tell sharp the same limit as a
// second guard.
const MAX_INPUT_PIXELS = 50_000_000;

// What we accept, by what the file really IS (sharp reads its content), never
// by its name or by the type the browser says it has: "cat.jpg" holding text is
// still refused.
const ACCEPTED_FORMATS = new Set(["jpeg", "png", "webp"]);

// How each kind of photo is stored. Every stored photo is a square of exactly
// this size: the whole photo is fitted inside ("contain"), and the space left
// over is filled with `background`. Nothing is cut off.
//   - product: 800×800 on WHITE, like the photos in public/images/products/.
//     `flatten` also paints see-through parts white, so a product never shows
//     the page's colour through it.
//   - shopLogo: 400×400, see-through kept (logos are often cut-out shapes).
const PURPOSES = {
  product: { size: 800, background: "#ffffff", flatten: true },
  shopLogo: { size: 400, background: { r: 0, g: 0, b: 0, alpha: 0 }, flatten: false },
};

// WebP quality from 1 to 100. 80 looks the same as the original on a phone
// screen and keeps a product photo around 30-80 KB.
const WEBP_QUALITY = 80;

// --- Addresses -----------------------------------------------------------

// Uploaded photos are served under this path, outside /api, next to the
// committed photos in /images/products/. Like those, the address stored in the
// database is RELATIVE, so the apps keep building BACKEND_ORIGIN + imageUrl.
const UPLOADS_URL = "/images/uploads";

function uploadedImageUrl(imageId) {
  return `${UPLOADS_URL}/${imageId}.webp`;
}

// The other way round: the Image id inside an address, or null when the
// address isn't an upload (a committed photo, or the placeholder).
const UPLOADED_URL_PATTERN = /^\/images\/uploads\/([0-9a-f]{24})\.webp$/;
function uploadedImageId(url) {
  const match = typeof url === "string" ? UPLOADED_URL_PATTERN.exec(url) : null;
  return match ? match[1] : null;
}

// Deletes the stored photo behind an address, if it IS an uploaded one. Called
// after a photo is replaced or removed, so photos nobody shows don't pile up
// in the database. A committed photo or the placeholder is left alone: those
// are files in git, not documents.
async function deleteUploadedImage(url) {
  const id = uploadedImageId(url);
  if (id) {
    await Image.deleteOne({ _id: id });
  }
}

// --- Receiving the file --------------------------------------------------

// multer, set up for one photo in a form field named "image", kept in MEMORY
// (req.file.buffer). We never write it to disk: Render would delete it anyway,
// and sharp reads straight from memory.
const receiveOnePhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10 },
}).single("image");

// The middleware a photo route puts before its controller. It turns multer's
// own errors into OUR errors with a status and a code, so the central error
// handler never has to know about multer.
//
// It does NOT insist on a file: the controller checks that AFTER its own
// checks (valid id, product exists, may edit it), so a wrong product id is
// reported as such even when no photo was sent. A request that isn't a form at
// all (say, JSON) simply arrives with no req.file.
function receivePhoto(req, res, next) {
  receiveOnePhoto(req, res, (err) => {
    if (!err) {
      return next();
    }
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next({ status: 413, code: "image_too_large", message: "The photo is too big (max 5 MB)" });
    }
    if (err instanceof multer.MulterError) {
      // A file in a field with another name, two files, too many fields...
      return next({ status: 400, code: "image_required", message: 'Send one photo in a form field named "image"' });
    }
    // The form itself was broken (cut off halfway, badly built).
    return next({ status: 400, code: "invalid_image", message: "The upload could not be read. Please try again" });
  });
}

// The 400 for "no photo was sent". The controller uses it after its own checks.
const PHOTO_REQUIRED = {
  status: 400,
  code: "image_required",
  message: 'Send one photo in a form field named "image"',
};

// --- Checking and converting the photo -----------------------------------

// Turns an uploaded file into the photo we store. Returns { problem } (pass it
// to next()) or { image: { data, bytes, width, height } }, ready for
// Image.create().
//
// The steps, in order:
//   1. Read what the file says about itself (metadata). This doesn't decode
//      the picture yet, so it's quick and safe even for a huge one. Not an
//      image at all → sharp throws → invalid_image.
//   2. Refuse formats we don't accept, and too many pixels.
//   3. rotate() with no angle = "turn it upright". Phones don't turn a photo
//      when you hold the phone sideways: they save it as taken and add a note
//      ("orientation") saying how to turn it for viewing. We apply that note,
//      because the next step throws all such notes away.
//   4. Fit it into the square for its purpose (see PURPOSES).
//   5. Save as WebP. sharp keeps NO metadata unless asked to, so the EXIF data
//      (camera model, date, and the GPS position of where the photo was
//      taken) is gone. A seller's photo must never reveal where they live.
async function processImage(buffer, purpose) {
  const { size, background, flatten } = PURPOSES[purpose];
  const notAnImage = {
    problem: { status: 400, code: "invalid_image", message: "That file is not a JPEG, PNG or WebP photo" },
  };

  let meta;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    return notAnImage;
  }
  if (!ACCEPTED_FORMATS.has(meta.format)) {
    return notAnImage;
  }
  if (!meta.width || !meta.height || meta.width * meta.height > MAX_INPUT_PIXELS) {
    return {
      problem: { status: 413, code: "image_too_large", message: "The photo has too many pixels (max 50 megapixels)" },
    };
  }

  try {
    let pipeline = sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).rotate();
    if (flatten) {
      pipeline = pipeline.flatten({ background });
    }
    const { data, info } = await pipeline
      .resize(size, size, { fit: "contain", background })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return { image: { data, bytes: info.size, width: info.width, height: info.height } };
  } catch {
    // The header looked fine but the picture inside is broken (a cut-off file).
    return notAnImage;
  }
}

module.exports = {
  UPLOADS_URL,
  MAX_UPLOAD_BYTES,
  receivePhoto,
  PHOTO_REQUIRED,
  processImage,
  uploadedImageUrl,
  uploadedImageId,
  deleteUploadedImage,
};
