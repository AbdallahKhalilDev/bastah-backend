// The ONE place every error ends up. Controllers call next({ status, message }),
// and asyncHandler forwards anything thrown. This turns it into a JSON reply.
//
// It sorts every error into one of five kinds, checked in this order:
//   1. a duplicate in a unique index      → 409
//   2. Mongoose CastError (bad id)        → 400
//   3. Mongoose ValidationError           → 400
//   4. one of OUR errors (has a status)   → that status, our message, maybe a
//                                           code and details
//   5. anything else (a real crash)       → 500 with a generic message
// Whatever the kind, the FULL error is printed to the server log first, so the
// details are never lost. They are only kept away from the user.

// MongoDB's own error number for "a unique index already has this value".
// Example: two sign-ups with the same email arriving at the same moment. Both
// pass the controller's "is this email taken?" check, then the database refuses
// the second save. Without this mapping, that would reach the user as a 500
// ("server broke") when it's really a 409 ("that already exists").
const DUPLICATE_KEY = 11000;

// What a user sees when the server itself broke. Deliberately vague: the real
// message ("connect ECONNREFUSED 10.0.0.5:27017", "Cannot read properties of
// undefined") tells an attacker how the server is built and tells a customer
// nothing useful. The details stay in the server log.
const GENERIC_MESSAGE = "Something went wrong";

function errorHandler(err, req, res, next) {
  console.error(err);

  if (err.code === DUPLICATE_KEY) {
    // err.keyValue says which field clashed, e.g. { email: "sara@x.com" }.
    // For email we reuse register's exact message, so the app sees ONE message
    // for "email taken", whichever way it was caught.
    const field = Object.keys(err.keyValue || {})[0];
    const message = field === "email" ? "Email already registered" : "This already exists";
    return res.status(409).json({ error: message });
  }

  // A SAFETY NET. Controllers check ids with ObjectId.isValid before querying,
  // and validate bodies with zod before saving. If one of those checks is ever
  // forgotten, Mongoose throws one of these two errors instead. Either way the
  // REQUEST was wrong, not the server, so the honest answer is 400, not 500.
  //
  // CastError: a value that can't become the right type, usually an id that
  // isn't an id ("abc"). err.path is the field; "_id" reads better as "id".
  if (err.name === "CastError") {
    const field = err.path === "_id" ? "id" : err.path;
    return res.status(400).json({ error: `Invalid ${field}` });
  }
  // ValidationError: the schema refused a value (a required field missing, a
  // rating of 2.5, ...). err.errors holds one entry per bad field; like zod, we
  // report the first one. Most of these messages are our own schema texts.
  if (err.name === "ValidationError") {
    const first = Object.values(err.errors || {})[0];
    return res.status(400).json({ error: first ? first.message : "Invalid input" });
  }

  const status = err.status || 500;

  // A 5xx means the SERVER failed. Whatever message came with it is internal,
  // so the user only gets the generic text (and never a code, see below).
  if (status >= 500) {
    return res.status(status).json({ error: GENERIC_MESSAGE });
  }

  const body = { error: err.message || GENERIC_MESSAGE };

  // An optional `code`: a short fixed label (e.g. "wrong_portal") that the app
  // can match on to show its own translated text. Most errors don't have one,
  // and then the reply is just { error } as always.
  //
  // We pass it on ONLY for errors WE created with next({ status, message, code }).
  // Those always have a `status`. Errors thrown by Node or a library often carry
  // a `code` of their own (like "ECONNREFUSED" when the database is down), and
  // that internal detail must never reach users. Those errors have no `status`,
  // so this check filters them out.
  if (err.status && typeof err.code === "string") {
    body.code = err.code;
  }

  // Optional `details`: a small object with what the app needs to offer the
  // next step, e.g. { listing: "<id>" } on "already listed", so it can open
  // "edit price" straight away. The same rule as `code`: only errors WE made
  // (they have a status) may carry it, and never a 5xx (returned above).
  if (err.status && err.details && typeof err.details === "object") {
    body.details = err.details;
  }

  res.status(status).json(body);
}

module.exports = errorHandler;
