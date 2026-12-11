// Lightweight end-to-end tests for the Products + Listings endpoints.
//
// How it works, in plain language:
//   1. It points the app at a SEPARATE database ("bastah_test"), so your real
//      "bastah" data is never touched. It wipes that test DB clean each run.
//   2. It seeds a few rows directly (a category, some users, some shops) and
//      mints login tokens, so we have something to act on.
//   3. It starts the real Express app on a random free port and calls the
//      endpoints over HTTP exactly like Postman would — then checks the status
//      code and response body of each call.
//   4. It prints a ✓ or ✗ per check and exits non-zero if anything failed, then
//      drops the test DB and shuts down.
//
// Run it with:  npm test   (your local MongoDB must be running, same as dev).

// Set config BEFORE requiring the app. We use a throwaway DB name and a fixed
// test secret so the tokens we mint below verify against the same secret the
// auth middleware reads.
process.env.MONGO_URI =
  process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017/bastah_test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
// Login and register really sign tokens, and signing fails without an expiry.
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "1h";
// Small rate limits, so the rate-limit tests can reach them in a few requests.
// (Every other request gets its own made-up IP address in req() below, so the
// rest of the suite never comes near these limits.)
process.env.LOGIN_MAX_FAILED_ATTEMPTS = "3";
process.env.AUTH_MAX_REQUESTS = "12";
process.env.UPLOAD_MAX_PER_HOUR = "20";

const path = require("path");
const { execFile } = require("child_process");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const sharp = require("sharp");
const app = require("../app");
const { missingEnv } = require("../config/env");
const errorHandler = require("../middleware/errorHandler");

const Category = require("../models/Category");
const User = require("../models/User");
const Shop = require("../models/Shop");

// --- tiny test helpers --------------------------------------------------
let passed = 0;
let failed = 0;
function check(name, condition) {
  if (condition) {
    passed++;
    console.log("  ✓ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name);
  }
}

let base = ""; // filled in once the server is listening

// Every request pretends to come from a DIFFERENT computer, by sending a made-up
// IP in X-Forwarded-For (the header Render's proxy sets; the app trusts one
// proxy, see "trust proxy" in app.js). So the hundreds of logins and sign-ups
// in this file never add up on one rate-limit counter. A test that WANTS
// requests to share a counter passes the same `ip` each time.
let fakeIpCounter = 0;
function nextFakeIp() {
  fakeIpCounter++;
  return `10.${(fakeIpCounter >> 16) & 255}.${(fakeIpCounter >> 8) & 255}.${fakeIpCounter & 255}`;
}

async function req(method, path, { token, body, ip } = {}) {
  const headers = { "X-Forwarded-For": ip || nextFakeIp() };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = "Bearer " + token;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* some responses have no body */
  }
  return { status: res.status, body: json, headers: res.headers };
}

function tokenFor(user) {
  return jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET);
}

// A well-formed ObjectId that doesn't exist in the DB — for "not found" tests.
const FAKE_ID = new mongoose.Types.ObjectId().toString();

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase(); // start from a clean slate

  // Build indexes now (important!): the unique (shop, product) index must exist
  // before we test that a duplicate listing is rejected with 409.
  const Listing = require("../models/Listing");
  const Product = require("../models/Product");
  const Review = require("../models/Review");
  const Cart = require("../models/Cart");
  const Order = require("../models/Order");
  const Area = require("../models/Area");
  const Notification = require("../models/Notification");
  const Image = require("../models/Image");
  await Promise.all([
    Notification.init(),
    Listing.init(),
    Product.init(),
    Shop.init(),
    Review.init(),
    Cart.init(),
    Order.init(),
    Area.init(),
    // The unique email index must exist before the "two sign-ups at the same
    // moment" test, or the database couldn't refuse the second one.
    User.init(),
  ]);

  // --- seed data ---
  const category = await Category.create({
    name: "Grocery",
    nameAr: "بقالة",
    slug: "grocery",
  });

  const seller = await User.create({
    name: "Seller",
    email: "seller@test.com",
    passwordHash: "x",
    role: "seller",
  });
  const otherSeller = await User.create({
    name: "Other Seller",
    email: "other@test.com",
    passwordHash: "x",
    role: "seller",
  });
  const admin = await User.create({
    name: "Admin",
    email: "admin@test.com",
    passwordHash: "x",
    role: "admin",
  });
  const customer = await User.create({
    name: "Customer",
    email: "customer@test.com",
    passwordHash: "x",
    role: "customer",
  });
  const customer2 = await User.create({
    name: "Second Customer",
    email: "customer2@test.com",
    passwordHash: "x",
    role: "customer",
  });

  const shopA = await Shop.create({ owner: seller._id, name: "Shop A", phone: "1" });
  const shopB = await Shop.create({ owner: seller._id, name: "Shop B", phone: "2" });
  const otherShop = await Shop.create({
    owner: otherSeller._id,
    name: "Other Shop",
    phone: "3",
  });
  const inactiveShop = await Shop.create({
    owner: seller._id,
    name: "Hidden Shop",
    phone: "4",
    isActive: false,
  });

  const sellerToken = tokenFor(seller);
  const adminToken = tokenFor(admin);
  const customerToken = tokenFor(customer);
  const customer2Token = tokenFor(customer2);

  // Step 19.4: a customer may only review a shop after an order there was
  // completed (or cancelled by the shop). Sections that test something ELSE
  // about reviews (ratings, alerts, muting, the admin list) use this to give
  // the customer such an order, written straight to the database. They delete
  // it again right after posting the review (see dropOrders), so every order
  // count later in this file stays exactly as it was. The gate itself is
  // tested properly in "Review gate: only after a real order".
  const completedOrderFor = (customerId, shopId) =>
    Order.create({
      customer: customerId,
      shop: shopId,
      items: [
        {
          listing: new mongoose.Types.ObjectId(),
          product: new mongoose.Types.ObjectId(),
          productName: "Review pass",
          productNameAr: "تقييم",
          priceAtOrder: 1,
          quantity: 1,
        },
      ],
      subtotal: 1,
      total: 1,
      contactPhone: "0599",
      status: "completed",
    });
  const dropOrders = (...orders) => Order.deleteMany({ _id: { $in: orders.map((o) => o._id) } });

  // Start the real app on a random free port.
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = "http://localhost:" + server.address().port;

  // Silence the central error handler's console noise (our tests trigger many
  // expected 4xx errors). We keep the messages and only print them if a check
  // fails, so real surprises still surface.
  const originalError = console.error;
  const errorLog = [];
  console.error = (...args) => errorLog.push(args);

  try {
    let r;

    // ================= Auth: startup settings check =================
    console.log("\nRequired environment variables (config/env.js)");
    check(
      "nothing set → all three are reported missing",
      missingEnv({}).join(",") === "MONGO_URI,JWT_SECRET,JWT_EXPIRES_IN"
    );
    check(
      "an empty or blank value counts as missing",
      missingEnv({ MONGO_URI: "x", JWT_SECRET: "  ", JWT_EXPIRES_IN: "" }).join(",") ===
        "JWT_SECRET,JWT_EXPIRES_IN"
    );
    check(
      "all three set → nothing missing",
      missingEnv({ MONGO_URI: "x", JWT_SECRET: "y", JWT_EXPIRES_IN: "7d" }).length === 0
    );

    // ================= Auth: POST /api/auth/register =================
    console.log("\nPOST /api/auth/register");
    const signup = {
      name: "  New Customer  ",
      email: "  New.Customer@Test.com ",
      password: "secret123",
      phone: " 0599000000 ",
    };

    r = await req("POST", "/api/auth/register", { body: { ...signup, role: "admin" } });
    check("valid sign-up → 201", r.status === 201);
    check("...returns a token, so the new user is logged in at once", typeof r.body.token === "string");
    check("...returns the user", r.body.user && r.body.user.id);
    check("...as a customer, even though the body said role: admin", r.body.user.role === "customer");
    check("...name and phone trimmed", r.body.user.name === "New Customer" && r.body.user.phone === "0599000000");
    check("...email trimmed and lowercased", r.body.user.email === "new.customer@test.com");
    check("...never exposes passwordHash", !("passwordHash" in r.body.user));
    const signupToken = r.body.token;

    r = await req("GET", "/api/auth/me", { token: signupToken });
    check("the sign-up token works on /me → 200", r.status === 200);
    check("...and belongs to the new user", r.body.user.email === "new.customer@test.com");

    r = await req("POST", "/api/auth/register", {
      body: { ...signup, email: "NEW.CUSTOMER@test.com" },
    });
    check("same email in different capitals → 409", r.status === 409);
    check("...'Email already registered'", r.body.error === "Email already registered");

    // Five sign-ups with ONE email, all sent at the same moment. Several pass the
    // "is this email taken?" check before any is saved; the database's unique
    // index refuses the rest. Exactly one must win, and the others must get a
    // clean 409, never a 500.
    const raceBodies = Array.from({ length: 5 }, () => ({
      ...signup,
      email: "race@test.com",
    }));
    const race = await Promise.all(
      raceBodies.map((body) => req("POST", "/api/auth/register", { body }))
    );
    const raceStatuses = race.map((x) => x.status);
    check("5 simultaneous sign-ups, one email → exactly one 201", raceStatuses.filter((s) => s === 201).length === 1);
    check("...the other four → 409", raceStatuses.filter((s) => s === 409).length === 4);
    check(
      "...each 409 says 'Email already registered'",
      race.filter((x) => x.status === 409).every((x) => x.body.error === "Email already registered")
    );

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "short@test.com", password: "12345" } });
    check("password under 6 characters → 400", r.status === 400);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "long1@test.com", password: "a".repeat(73) } });
    check("password of 73 English letters (73 bytes) → 400", r.status === 400);
    check("...says it's too long", /too long/.test(r.body.error));

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "long2@test.com", password: "a".repeat(72) } });
    check("password of exactly 72 English letters → 201", r.status === 201);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "arabic1@test.com", password: "ب".repeat(37) } });
    check("password of 37 Arabic letters (74 bytes) → 400", r.status === 400);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "arabic2@test.com", password: "ب".repeat(36) } });
    check("password of 36 Arabic letters (72 bytes) → 201", r.status === 201);

    r = await req("POST", "/api/auth/login", { body: { email: "arabic2@test.com", password: "ب".repeat(36) } });
    check("...and that Arabic password logs in → 200", r.status === 200);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "name@test.com", name: "x".repeat(101) } });
    check("name over 100 characters → 400", r.status === 400);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "blank@test.com", name: "    " } });
    check("name of only spaces → 400 'Name is required'", r.status === 400 && r.body.error === "Name is required");

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "phone@test.com", phone: "1".repeat(21) } });
    check("phone over 20 characters → 400", r.status === 400);

    r = await req("POST", "/api/auth/register", { body: { ...signup, email: "x".repeat(250) + "@t.co" } });
    check("email over 254 characters → 400 'Email is too long'", r.status === 400 && r.body.error === "Email is too long");

    r = await req("POST", "/api/auth/register", { body: { name: "No Phone", email: "nophone@test.com", password: "secret123" } });
    check("missing phone → 400", r.status === 400);

    // ================= Auth: POST /api/auth/login =================
    console.log("\nPOST /api/auth/login");
    r = await req("POST", "/api/auth/login", {
      body: { email: "  NEW.customer@test.com ", password: "secret123" },
    });
    check("right password (email in any capitals, with spaces) → 200", r.status === 200);
    check("...returns a token", typeof r.body.token === "string");
    check("...returns the user with their role", r.body.user && r.body.user.role === "customer");
    check("...never exposes passwordHash", !("passwordHash" in r.body.user));
    const loginToken = r.body.token;

    r = await req("GET", "/api/auth/me", { token: loginToken });
    check("the login token works on /me → 200", r.status === 200);

    const wrongPassword = await req("POST", "/api/auth/login", {
      body: { email: "new.customer@test.com", password: "wrong-password" },
    });
    const unknownEmail = await req("POST", "/api/auth/login", {
      body: { email: "nobody@test.com", password: "secret123" },
    });
    check("wrong password → 401", wrongPassword.status === 401);
    check("unknown email → 401", unknownEmail.status === 401);
    check(
      "...both give the SAME message, so nobody can test which emails exist",
      wrongPassword.body.error === "Invalid email or password" &&
        unknownEmail.body.error === wrongPassword.body.error
    );

    r = await req("POST", "/api/auth/login", { body: { email: "new.customer@test.com" } });
    check("missing password → 400", r.status === 400);

    r = await req("POST", "/api/auth/login", { body: { email: "not-an-email", password: "secret123" } });
    check("malformed email → 400", r.status === 400);

    // ================= Auth: GET /api/auth/me =================
    console.log("\nGET /api/auth/me");
    r = await req("GET", "/api/auth/me");
    check("no token → 401", r.status === 401);

    r = await req("GET", "/api/auth/me", { token: "not-a-real-token" });
    check("garbage token → 401", r.status === 401);

    // ================= Auth: one login page per role =================
    console.log("\nLogin per role (/login, /seller/login, /admin/login)");
    // The seeded seller/admin at the top have a fake password hash ("x"), so
    // they can't log in. These two get a REAL bcrypt hash of "secret123".
    const realHash = await bcrypt.hash("secret123", 10);
    await User.create({
      name: "Portal Seller",
      email: "portal.seller@test.com",
      phone: "0599111111",
      passwordHash: realHash,
      role: "seller",
    });
    await User.create({
      name: "Portal Admin",
      email: "portal.admin@test.com",
      phone: "0599222222",
      passwordHash: realHash,
      role: "admin",
    });

    // Every account tries every login page: 3 accounts × 3 pages. Its own page
    // lets it in; the other two refuse it.
    const portals = [
      { path: "/api/auth/login", role: "customer", email: "new.customer@test.com", wrongMsg: "This is not a customer account" },
      { path: "/api/auth/seller/login", role: "seller", email: "portal.seller@test.com", wrongMsg: "This is not a seller account" },
      { path: "/api/auth/admin/login", role: "admin", email: "portal.admin@test.com", wrongMsg: "This is not an admin account" },
    ];
    const portalTokens = {};
    for (const page of portals) {
      for (const account of portals) {
        r = await req("POST", page.path, {
          body: { email: account.email, password: "secret123" },
        });
        if (page.role === account.role) {
          check(
            `${account.role} on ${page.path} → 200 with a token and role ${account.role}`,
            r.status === 200 && typeof r.body.token === "string" && r.body.user.role === account.role
          );
          portalTokens[account.role] = r.body.token;
        } else {
          check(`${account.role} on ${page.path} → 403 '${page.wrongMsg}'`, r.status === 403 && r.body.error === page.wrongMsg);
          check("...with code 'wrong_portal' and no token", r.body.code === "wrong_portal" && !("token" in r.body));
        }
      }
    }

    // The tokens from the new pages are real, working tokens.
    r = await req("GET", "/api/auth/me", { token: portalTokens.seller });
    check("token from /seller/login works on /me (role seller)", r.status === 200 && r.body.user.role === "seller");
    r = await req("GET", "/api/orders/incoming", { token: portalTokens.seller });
    check("...and opens a seller-only route → 200", r.status === 200);
    r = await req("GET", "/api/orders/incoming", { token: portalTokens.admin });
    check("token from /admin/login opens an admin route → 200", r.status === 200);

    // The wrong-page message only appears after a CORRECT password. With a wrong
    // password, a stranger learns nothing about what kind of account it is.
    r = await req("POST", "/api/auth/login", {
      body: { email: "portal.seller@test.com", password: "wrong-password" },
    });
    check("seller email on the customer page with a WRONG password → 401, not 403", r.status === 401);
    check("...the usual 'Invalid email or password'", r.body.error === "Invalid email or password");
    check("...and no code (only the wrong-page error has one)", !("code" in r.body));

    r = await req("POST", "/api/auth/admin/login", {
      body: { email: "nobody@test.com", password: "secret123" },
    });
    check("unknown email on the admin page → 401", r.status === 401);

    r = await req("POST", "/api/auth/seller/login", { body: { email: "portal.seller@test.com" } });
    check("seller page, missing password → 400", r.status === 400);

    r = await req("POST", "/api/auth/admin/register", {
      body: { name: "Hacker", email: "hacker@test.com", password: "secret123", phone: "1" },
    });
    check("there is NO admin sign-up: POST /api/auth/admin/register → 404", r.status === 404);
    check("...and no admin account was created", !(await User.exists({ email: "hacker@test.com" })));

    // ================= Central error handler: the optional `code` =================
    // Called directly with a fake `res`, because there's no endpoint that can
    // make a database-down error on demand.
    console.log("\nError handler: which errors may carry a code");
    function fakeRes() {
      return {
        statusCode: null,
        body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; },
      };
    }
    let fr = fakeRes();
    errorHandler({ status: 403, message: "Nope", code: "wrong_portal" }, {}, fr, () => {});
    check("our own error with a code → the code is sent", fr.statusCode === 403 && fr.body.code === "wrong_portal");

    fr = fakeRes();
    errorHandler({ status: 404, message: "Not found" }, {}, fr, () => {});
    check("our own error without a code → just { error }", Object.keys(fr.body).join() === "error");

    fr = fakeRes();
    const dbDown = new Error("connect ECONNREFUSED 127.0.0.1:27017");
    dbDown.code = "ECONNREFUSED";
    errorHandler(dbDown, {}, fr, () => {});
    check("a Node error with its own code (database down) → 500", fr.statusCode === 500);
    check("...and its internal code is NOT sent to the user", !("code" in fr.body));
    check(
      "...and neither is its internal message",
      fr.body.error === "Something went wrong" && !JSON.stringify(fr.body).includes("ECONNREFUSED")
    );

    // Step 19.1. Controllers check ids before querying, but if one ever forgets,
    // Mongoose's own errors must still reach the user as a 400 (their request was
    // wrong), and a real crash must never show how the server is built.
    console.log("\nError handler: Mongoose errors become 400, crashes stay private");

    fr = fakeRes();
    errorHandler(new mongoose.Error.CastError("ObjectId", "abc", "_id"), {}, fr, () => {});
    check("an id that isn't an id (CastError) → 400, not 500", fr.statusCode === 400);
    check('...saying "Invalid id"', fr.body.error === "Invalid id");

    fr = fakeRes();
    errorHandler(new mongoose.Error.CastError("ObjectId", "abc", "category"), {}, fr, () => {});
    check(
      "a CastError on another field names that field",
      fr.statusCode === 400 && fr.body.error === "Invalid category"
    );

    fr = fakeRes();
    const badReview = new Review({ author: FAKE_ID, shop: FAKE_ID, rating: 2.5 }).validateSync();
    errorHandler(badReview, {}, fr, () => {});
    check("a value the schema rejects (ValidationError) → 400", fr.statusCode === 400);
    check("...with the schema's own message", fr.body.error === "Rating must be a whole number from 1 to 5");

    fr = fakeRes();
    errorHandler(new Error("Cannot read properties of undefined (reading 'secret')"), {}, fr, () => {});
    check("a real crash → 500", fr.statusCode === 500);
    check(
      "...with a generic message instead of the internal one",
      fr.body.error === "Something went wrong" && !JSON.stringify(fr.body).includes("secret")
    );

    fr = fakeRes();
    errorHandler({ status: 503, message: "pool exhausted on 10.0.0.5" }, {}, fr, () => {});
    check(
      "any 5xx keeps its status but hides its message",
      fr.statusCode === 503 && fr.body.error === "Something went wrong"
    );

    // Through the real app: broken JSON is refused by express.json itself, with
    // its own status 400. That must still reach the user as a 400.
    const brokenJson = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": nextFakeIp() },
      body: "{ not json",
    });
    check("broken JSON in a request → still 400", brokenJson.status === 400);

    // ================= Seller sign-up, with the first shop =================
    console.log("\nPOST /api/auth/seller/register (seller + first shop)");
    const sellerSignup = {
      name: "  Ahmad Seller ",
      email: "ahmad.seller@test.com",
      password: "secret123",
      phone: "0599333333",
      shop: {
        name: "  Ahmad Market  ",
        area: "Rimal",
        address: "Omar Al-Mukhtar St.",
        description: "Fresh vegetables",
      },
    };
    // Every email this section signs up with, so we can tidy up at the end.
    const signupEmails = [
      "ahmad.seller@test.com",
      "own.phone@test.com",
      "no.shop@test.com",
      "unlucky@test.com",
    ];
    const noAccount = async (email) => !(await User.exists({ email }));

    // A sneaky body: it tries to pick the role, the shop's owner, a verified
    // badge, a perfect rating, and to start the shop hidden. All must be ignored.
    r = await req("POST", "/api/auth/seller/register", {
      body: {
        ...sellerSignup,
        role: "admin",
        shop: {
          ...sellerSignup.shop,
          owner: seller._id.toString(),
          isVerified: true,
          ratingAvg: 5,
          ratingCount: 99,
          isActive: false,
        },
      },
    });
    check("valid seller sign-up → 201", r.status === 201);
    check("...the account is a seller (role: admin in the body ignored)", r.body.user?.role === "seller");
    check("...with a token, so they're logged in at once", typeof r.body.token === "string");
    check("...never exposes passwordHash", r.body.user && !("passwordHash" in r.body.user));
    const newShop = r.body.shop || {};
    const newSellerToken = r.body.token;
    check("...returns the new shop, name trimmed", newShop.name === "Ahmad Market");
    check("...owned by the NEW seller (owner in the body ignored)", newShop.owner === r.body.user?.id);
    check(
      "...area, address and description saved",
      newShop.area === "Rimal" && newShop.address === "Omar Al-Mukhtar St." && newShop.description === "Fresh vegetables"
    );
    check("...no shop phone sent → the shop uses the seller's phone", newShop.phone === "0599333333");
    check("...active (isActive: false in the body ignored)", newShop.isActive === true);
    check(
      "...not verified, no rating (body values ignored)",
      newShop.isVerified === false && newShop.ratingAvg === 0 && newShop.ratingCount === 0
    );

    r = await req("GET", "/api/shops/" + newShop._id);
    check("the new shop is public right away (GET /api/shops/:id → 200)", r.status === 200);

    r = await req("POST", "/api/auth/seller/login", {
      body: { email: "ahmad.seller@test.com", password: "secret123" },
    });
    check("the new seller logs in on the seller page → 200", r.status === 200);
    r = await req("POST", "/api/auth/login", {
      body: { email: "ahmad.seller@test.com", password: "secret123" },
    });
    check("...and the customer page refuses them → 403 wrong_portal", r.status === 403 && r.body.code === "wrong_portal");

    r = await req("PATCH", "/api/shops/" + newShop._id, {
      token: newSellerToken,
      body: { description: "Fresh fruit too" },
    });
    check(
      "the sign-up token can edit the new shop (they own it) → 200",
      r.status === 200 && r.body.shop?.description === "Fresh fruit too"
    );

    r = await req("POST", "/api/auth/seller/register", {
      body: {
        ...sellerSignup,
        email: "own.phone@test.com",
        shop: { name: "Own Phone Shop", phone: "082000000", category: category._id.toString() },
      },
    });
    check("shop with its own phone → 201, and the shop keeps that phone", r.status === 201 && r.body.shop?.phone === "082000000");
    check("...the chosen category is saved", r.body.shop?.category === category._id.toString());

    // --- Anything wrong → 400/409, and NOTHING is saved ---
    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: undefined },
    });
    check("no shop at all → 400 'Shop details are required'", r.status === 400 && r.body.error === "Shop details are required");
    check("...and NO account was created", await noAccount("no.shop@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: { area: "Rimal" } },
    });
    check("shop without a name → 400 'Shop name is required'", r.status === 400 && r.body.error === "Shop name is required");
    check("...and NO account was created", await noAccount("no.shop@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: { name: "    " } },
    });
    check("shop name of only spaces → 400 'Shop name is required'", r.status === 400 && r.body.error === "Shop name is required");

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: { name: "X", description: "d".repeat(1001) } },
    });
    check("shop description over 1000 characters → 400", r.status === 400 && /Description is too long/.test(r.body.error));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: { name: "X", category: "abc" } },
    });
    check("malformed category id → 400 'Invalid category id'", r.status === 400 && r.body.error === "Invalid category id");
    check("...and NO account was created", await noAccount("no.shop@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", shop: { name: "X", category: FAKE_ID } },
    });
    check("category that doesn't exist → 400 'Category not found'", r.status === 400 && r.body.error === "Category not found");
    check("...and NO account was created", await noAccount("no.shop@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com", password: "123" },
    });
    check("account problem (password too short) → 400", r.status === 400);
    check("...and NO account was created", await noAccount("no.shop@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "new.customer@test.com", shop: { name: "Should Not Exist" } },
    });
    check("email already used (by a customer) → 409", r.status === 409 && r.body.error === "Email already registered");
    check("...and NO shop was created", !(await Shop.exists({ name: "Should Not Exist" })));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "no.shop@test.com" },
    });
    check("after all those failures, the same email signs up fine → 201", r.status === 201);

    // --- The safety net: the shop save fails AFTER the account was saved ---
    // We can't make the real database fail on cue, so for one request we swap
    // Shop.create for a function that always fails, then put the real one back.
    const realShopCreate = Shop.create;
    Shop.create = async () => {
      throw new Error("simulated database failure");
    };
    try {
      r = await req("POST", "/api/auth/seller/register", {
        body: { ...sellerSignup, email: "unlucky@test.com" },
      });
    } finally {
      Shop.create = realShopCreate;
    }
    check("shop save fails after the account was made → 500", r.status === 500);
    check("...and the account is removed again: never a seller without a shop", await noAccount("unlucky@test.com"));

    r = await req("POST", "/api/auth/seller/register", {
      body: { ...sellerSignup, email: "unlucky@test.com" },
    });
    check("...so the same person can simply try again → 201", r.status === 201);

    // --- The shared shop rules now also protect /api/shops ---
    console.log("\nShared shop rules on POST/PATCH /api/shops");
    r = await req("POST", "/api/shops", { token: sellerToken, body: { name: "   ", phone: "1" } });
    check("POST: shop name of only spaces → 400", r.status === 400 && r.body.error === "Shop name is required");

    r = await req("POST", "/api/shops", { token: sellerToken, body: { name: "Long", phone: "1", address: "a".repeat(201) } });
    check("POST: address over 200 characters → 400", r.status === 400 && /Address is too long/.test(r.body.error));

    r = await req("POST", "/api/shops", { token: sellerToken, body: { name: "No Phone" } });
    check("POST: missing phone → 400 'Shop phone is required'", r.status === 400 && r.body.error === "Shop phone is required");

    r = await req("PATCH", "/api/shops/" + shopA._id, { token: sellerToken, body: { category: "" } });
    check("PATCH: empty category → 400 'Invalid category id' (not a crash)", r.status === 400 && r.body.error === "Invalid category id");

    r = await req("PATCH", "/api/shops/" + shopA._id, { token: sellerToken, body: { name: "" } });
    check("PATCH: blanking the name → 400", r.status === 400);

    // Tidy up: remove the shops this section created, so the tests further down
    // see exactly the shops they expect.
    const signupIds = (await User.find({ email: { $in: signupEmails } }).select("_id")).map((u) => u._id);
    await Shop.deleteMany({ owner: { $in: signupIds } });

    // ================= Friendly messages for missing fields =================
    console.log("\nFriendly messages when a field is missing");
    r = await req("POST", "/api/auth/login", { body: {} });
    check("login with nothing → 400 'Email is required'", r.status === 400 && r.body.error === "Email is required");
    r = await req("POST", "/api/auth/login", { body: { email: "a@test.com" } });
    check("login without password → 400 'Password is required'", r.status === 400 && r.body.error === "Password is required");
    r = await req("POST", "/api/auth/register", { body: {} });
    check("sign-up with nothing → 400 'Name is required'", r.status === 400 && r.body.error === "Name is required");
    r = await req("POST", "/api/auth/register", { body: { name: "X" } });
    check("sign-up without email → 400 'Email is required'", r.status === 400 && r.body.error === "Email is required");

    // ================= My account: PATCH /api/auth/me =================
    console.log("\nPATCH /api/auth/me (edit my name and phone)");
    r = await req("POST", "/api/auth/register", {
      body: { name: "Me User", email: "me.user@test.com", password: "secret123", phone: "0599444444" },
    });
    const meToken = r.body.token;

    r = await req("PATCH", "/api/auth/me", {
      token: meToken,
      body: { name: "  Me Renamed  ", phone: " 0599555555 ", email: "hijack@test.com", role: "admin" },
    });
    check("change name and phone → 200", r.status === 200);
    check("...name trimmed and updated", r.body.user?.name === "Me Renamed");
    check("...phone trimmed and updated", r.body.user?.phone === "0599555555");
    check("...email NOT changed (not allowed here)", r.body.user?.email === "me.user@test.com");
    check("...role NOT changed", r.body.user?.role === "customer");

    r = await req("GET", "/api/auth/me", { token: meToken });
    check("GET /me shows the new name (it was really saved)", r.body.user?.name === "Me Renamed");

    r = await req("PATCH", "/api/auth/me", { token: meToken, body: { phone: "0599666666" } });
    check(
      "only phone sent → phone changes, name stays",
      r.status === 200 && r.body.user?.name === "Me Renamed" && r.body.user?.phone === "0599666666"
    );

    r = await req("PATCH", "/api/auth/me", { token: meToken, body: {} });
    check("empty body → 200, nothing changes", r.status === 200 && r.body.user?.name === "Me Renamed");

    r = await req("PATCH", "/api/auth/me", { token: meToken, body: { name: "   " } });
    check("blank name → 400 'Name is required'", r.status === 400 && r.body.error === "Name is required");

    r = await req("PATCH", "/api/auth/me", { token: meToken, body: { phone: "1".repeat(21) } });
    check("phone over 20 characters → 400", r.status === 400);

    r = await req("PATCH", "/api/auth/me", { body: { name: "X" } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", "/api/auth/me", { token: portalTokens.seller, body: { name: "Portal Seller Renamed" } });
    check("works for a seller too → 200", r.status === 200 && r.body.user?.name === "Portal Seller Renamed");
    r = await req("PATCH", "/api/auth/me", { token: portalTokens.admin, body: { phone: "0599888888" } });
    check("...and for an admin → 200", r.status === 200 && r.body.user?.phone === "0599888888");

    // ================= My account: PATCH /api/auth/me/password =================
    console.log("\nPATCH /api/auth/me/password (change my password)");
    // The same account is ALSO logged in on a second device, say a laptop.
    r = await req("POST", "/api/auth/login", { body: { email: "me.user@test.com", password: "secret123" } });
    const laptopToken = r.body.token;

    r = await req("PATCH", "/api/auth/me/password", {
      token: meToken,
      body: { currentPassword: "wrong-one", newPassword: "newsecret456" },
    });
    check(
      "wrong current password → 400 'Current password is incorrect' (not 401)",
      r.status === 400 && r.body.error === "Current password is incorrect"
    );
    r = await req("GET", "/api/auth/me", { token: meToken });
    check("...and the user is still logged in after the failed attempt", r.status === 200);

    r = await req("PATCH", "/api/auth/me/password", { token: meToken, body: { newPassword: "newsecret456" } });
    check("missing current password → 400 'Current password is required'", r.status === 400 && r.body.error === "Current password is required");

    r = await req("PATCH", "/api/auth/me/password", { token: meToken, body: { currentPassword: "secret123", newPassword: "123" } });
    check("new password under 6 characters → 400", r.status === 400 && r.body.error === "Password must be at least 6 characters");

    r = await req("PATCH", "/api/auth/me/password", { token: meToken, body: { currentPassword: "secret123", newPassword: "a".repeat(73) } });
    check("new password over 72 bytes → 400", r.status === 400 && /too long/.test(r.body.error));

    r = await req("PATCH", "/api/auth/me/password", { body: { currentPassword: "secret123", newPassword: "newsecret456" } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", "/api/auth/me/password", {
      token: meToken,
      body: { currentPassword: "secret123", newPassword: "newsecret456" },
    });
    check("right current password → 200", r.status === 200);
    check("...returns a fresh token", typeof r.body.token === "string" && r.body.token !== meToken);
    const freshToken = r.body.token;

    r = await req("GET", "/api/auth/me", { token: freshToken });
    check("the fresh token works → 200 (this device stays logged in)", r.status === 200);
    r = await req("GET", "/api/auth/me", { token: meToken });
    check("the OLD token of this device → 401", r.status === 401);
    check(
      "...'Your password was changed. Please log in again'",
      r.body.error === "Your password was changed. Please log in again"
    );
    r = await req("GET", "/api/auth/me", { token: laptopToken });
    check("the laptop's token → 401 too (logged out everywhere)", r.status === 401);

    r = await req("POST", "/api/auth/login", { body: { email: "me.user@test.com", password: "secret123" } });
    check("the old password no longer logs in → 401", r.status === 401);
    r = await req("POST", "/api/auth/login", { body: { email: "me.user@test.com", password: "newsecret456" } });
    check("the new password logs in → 200", r.status === 200);

    r = await req("PATCH", "/api/auth/me/password", {
      token: freshToken,
      body: { currentPassword: "newsecret456", newPassword: "third789" },
    });
    check("changing it a second time → 200", r.status === 200);
    const thirdToken = r.body.token;
    r = await req("GET", "/api/auth/me", { token: freshToken });
    check("...the token from the first change stops working too → 401", r.status === 401);
    r = await req("GET", "/api/auth/me", { token: thirdToken });
    check("...the newest token works → 200", r.status === 200);

    // ================= auth: the database is the truth, not the token =================
    console.log("\nauth middleware reads the account from the database");

    // Tokens made BEFORE this update carry no tokenVersion. They must keep
    // working, or every user of the live app would be logged out at deploy.
    // (tokenFor() makes exactly that kind of token.)
    r = await req("GET", "/api/auth/me", { token: tokenFor(customer) });
    check("a token made before this update (no counter inside) still works → 200", r.status === 200);

    // An account saved before tokenVersion existed has NOTHING stored for it.
    // insertOne goes straight to MongoDB, skipping Mongoose's defaults, exactly
    // like the accounts already in Atlas.
    await User.collection.insertOne({
      name: "Old Account",
      email: "old.account@test.com",
      phone: "0599000002",
      role: "customer",
      passwordHash: realHash,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    r = await req("POST", "/api/auth/login", { body: { email: "old.account@test.com", password: "secret123" } });
    check("an account from before this update logs in → 200", r.status === 200);
    const oldAccountToken = r.body.token;
    r = await req("GET", "/api/auth/me", { token: oldAccountToken });
    check("...its token works → 200", r.status === 200);
    r = await req("PATCH", "/api/auth/me/password", {
      token: oldAccountToken,
      body: { currentPassword: "secret123", newPassword: "newsecret456" },
    });
    check("...and it can change its password (the counter starts from 0) → 200", r.status === 200);
    r = await req("GET", "/api/auth/me", { token: r.body.token });
    check("...with a working fresh token → 200", r.status === 200);

    // The account is deleted while its token is still valid.
    const doomed = await User.create({ name: "Doomed", email: "doomed@test.com", passwordHash: "x", role: "customer" });
    const doomedToken = tokenFor(doomed);
    r = await req("GET", "/api/auth/me", { token: doomedToken });
    check("token works while the account exists → 200", r.status === 200);
    await User.deleteOne({ _id: doomed._id });
    r = await req("GET", "/api/auth/me", { token: doomedToken });
    check("...account deleted → the same token gets 401", r.status === 401);

    // The role is read from the database, so a change counts at once.
    const promoted = await User.create({ name: "Promoted", email: "promoted@test.com", passwordHash: "x", role: "customer" });
    const promotedToken = tokenFor(promoted); // the token says "customer"
    r = await req("GET", "/api/orders/incoming", { token: promotedToken });
    check("a customer on a seller-only route → 403", r.status === 403);
    await User.updateOne({ _id: promoted._id }, { role: "seller" });
    r = await req("GET", "/api/orders/incoming", { token: promotedToken });
    check("...role changed to seller in the database → the SAME token now gets 200", r.status === 200);

    // A token that claims a role the account doesn't have. (Only someone with
    // our secret could make one, but it shows the database wins.)
    const liarToken = jwt.sign({ id: customer._id, role: "admin" }, process.env.JWT_SECRET);
    r = await req("GET", "/api/orders/incoming", { token: liarToken });
    check("a token saying 'admin' for a customer account → 403 (the database wins)", r.status === 403);

    // ================= Admin: the whole /api/admin area is guarded =================
    console.log("\n/api/admin: admins only (router-level guard)");
    const adminRoutes = [
      ["GET", "/api/admin/users"],
      ["GET", "/api/admin/users/" + customer._id],
      ["POST", "/api/admin/users"],
    ];
    for (const [method, url] of adminRoutes) {
      r = await req(method, url, { body: method === "POST" ? {} : undefined });
      check(`${method} ${url.replace(String(customer._id), ":id")}, no token → 401`, r.status === 401);
      r = await req(method, url, { token: customerToken, body: method === "POST" ? {} : undefined });
      check("...customer → 403", r.status === 403);
      r = await req(method, url, { token: sellerToken, body: method === "POST" ? {} : undefined });
      check("...seller → 403", r.status === 403);
    }
    r = await req("GET", "/api/admin/does-not-exist", { token: customerToken });
    check("a made-up admin path, as a customer → 403 (outsiders can't map the admin area)", r.status === 403);
    r = await req("GET", "/api/admin/does-not-exist", { token: adminToken });
    check("...the same path as an admin → 404", r.status === 404);

    // ================= Admin: GET /api/admin/users =================
    console.log("\nGET /api/admin/users (list, filter, search)");
    r = await req("GET", "/api/admin/users", { token: adminToken });
    check("admin → 200 with users, page, limit, total", r.status === 200 && Array.isArray(r.body.users) && r.body.page === 1);
    check("...total = every account in the database", r.body.total === (await User.countDocuments()));
    check("...no passwordHash anywhere", r.body.users.every((u) => !("passwordHash" in u)));
    check(
      "...newest first",
      r.body.users.every((u, i, all) => i === 0 || new Date(all[i - 1].createdAt) >= new Date(u.createdAt))
    );

    r = await req("GET", "/api/admin/users?role=seller", { token: adminToken });
    check("?role=seller → only sellers", r.status === 200 && r.body.users.every((u) => u.role === "seller"));
    check("...total = number of sellers", r.body.total === (await User.countDocuments({ role: "seller" })));

    r = await req("GET", "/api/admin/users?role=superuser", { token: adminToken });
    check("?role=superuser → 400 'Invalid role'", r.status === 400 && r.body.error === "Invalid role");

    r = await req("GET", "/api/admin/users?q=PORTAL", { token: adminToken });
    const portalEmails = (r.body.users || []).map((u) => u.email).sort().join(",");
    check(
      "?q=PORTAL → finds the portal seller and admin (any capitals)",
      portalEmails === "portal.admin@test.com,portal.seller@test.com"
    );

    r = await req("GET", "/api/admin/users?q=0599111111", { token: adminToken });
    check("?q=<phone number> → finds that account by phone", r.body.users?.length === 1 && r.body.users[0].email === "portal.seller@test.com");

    r = await req("GET", "/api/admin/users?q=portal&role=admin", { token: adminToken });
    check("?q + ?role together → only the portal admin", r.body.total === 1 && r.body.users[0].role === "admin");

    r = await req("GET", "/api/admin/users?q=" + encodeURIComponent("("), { token: adminToken });
    check("?q=( does not crash (search text is escaped) → 200", r.status === 200);

    r = await req("GET", "/api/admin/users?limit=2&page=2", { token: adminToken });
    check("?limit=2&page=2 → the second page of 2", r.status === 200 && r.body.page === 2 && r.body.limit === 2 && r.body.users.length === 2);

    // ================= Admin: GET /api/admin/users/:id =================
    console.log("\nGET /api/admin/users/:id");
    r = await req("GET", "/api/admin/users/not-an-id", { token: adminToken });
    check("malformed id → 400 'Invalid user id'", r.status === 400 && r.body.error === "Invalid user id");
    r = await req("GET", "/api/admin/users/" + FAKE_ID, { token: adminToken });
    check("unknown id → 404 'User not found'", r.status === 404 && r.body.error === "User not found");

    r = await req("GET", "/api/admin/users/" + customer._id, { token: adminToken });
    check("a customer → 200 with the user and an empty shops list", r.status === 200 && r.body.user?.email === "customer@test.com" && r.body.shops?.length === 0);
    check("...no passwordHash", !("passwordHash" in r.body.user));

    r = await req("GET", "/api/admin/users/" + seller._id, { token: adminToken });
    check(
      "a seller → ALL their shops",
      r.status === 200 && r.body.shops?.length === (await Shop.countDocuments({ owner: seller._id }))
    );
    check("...including the hidden one the public can't see", r.body.shops.some((s) => s.name === "Hidden Shop" && s.isActive === false));

    // ================= Admin: POST /api/admin/users =================
    console.log("\nPOST /api/admin/users (admin creates accounts)");
    const adminMade = { name: "Made By Admin", password: "secret123", phone: "0599121212" };

    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: { ...adminMade, email: "made.customer@test.com", role: "customer", shop: { name: "Ignored Shop" } },
    });
    check("create a customer → 201", r.status === 201 && r.body.user?.role === "customer");
    check("...no token in the reply (the admin stays logged in as themselves)", !("token" in r.body));
    check("...a shop sent for a customer is ignored", r.body.shop === null && !(await Shop.exists({ name: "Ignored Shop" })));
    r = await req("POST", "/api/auth/login", { body: { email: "made.customer@test.com", password: "secret123" } });
    check("...the new customer logs in on the customer page → 200", r.status === 200);

    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: { ...adminMade, email: "made.admin@test.com", role: "admin" },
    });
    check("create an admin → 201", r.status === 201 && r.body.user?.role === "admin");
    r = await req("POST", "/api/auth/admin/login", { body: { email: "made.admin@test.com", password: "secret123" } });
    check("...the new admin logs in on the admin page → 200", r.status === 200);
    r = await req("GET", "/api/admin/users", { token: r.body.token });
    check("...and can use the admin area at once → 200", r.status === 200);

    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: { ...adminMade, email: "made.seller@test.com", role: "seller", shop: { name: "Admin Made Market", area: "Rimal" } },
    });
    check("create a seller with a shop → 201", r.status === 201 && r.body.user?.role === "seller");
    check("...the shop is owned by the NEW seller, not the admin", r.body.shop?.owner === r.body.user?.id);
    check("...shop phone left out → the seller's phone", r.body.shop?.phone === "0599121212");
    r = await req("POST", "/api/auth/seller/login", { body: { email: "made.seller@test.com", password: "secret123" } });
    check("...the new seller logs in on the seller page → 200", r.status === 200);

    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: { ...adminMade, email: "shopless.seller@test.com", role: "seller" },
    });
    check("a seller WITHOUT a shop → 400 'Shop details are required'", r.status === 400 && r.body.error === "Shop details are required");
    check("...and no account was created", !(await User.exists({ email: "shopless.seller@test.com" })));

    r = await req("POST", "/api/admin/users", { token: adminToken, body: { ...adminMade, email: "norole@test.com" } });
    check("no role → 400 'Role must be customer, seller or admin'", r.status === 400 && r.body.error === "Role must be customer, seller or admin");
    r = await req("POST", "/api/admin/users", { token: adminToken, body: { ...adminMade, email: "norole@test.com", role: "superuser" } });
    check("an unknown role → 400", r.status === 400);

    r = await req("POST", "/api/admin/users", { token: adminToken, body: { ...adminMade, email: "made.customer@test.com", role: "customer" } });
    check("an email already in use → 409", r.status === 409 && r.body.error === "Email already registered");

    r = await req("POST", "/api/admin/users", { token: adminToken, body: { ...adminMade, email: "weak@test.com", role: "customer", password: "123" } });
    check("a password under 6 characters → 400 (same rules as sign-up)", r.status === 400);

    // Tidy up the shop this section created, so later tests see the shops they expect.
    await Shop.deleteMany({ name: "Admin Made Market" });

    // ================= The create-admin script =================
    // It runs as a SEPARATE program, exactly like `npm run create-admin`, against
    // the same test database (it inherits our MONGO_URI).
    console.log("\nnpm run create-admin (the script)");
    const runCreateAdmin = (args) =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [path.join(__dirname, "..", "scripts", "createAdmin.js"), ...args],
          { env: process.env },
          (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })
        );
      });

    let run = await runCreateAdmin(["first.admin@test.com", "First Admin", "0599999999"]);
    check("creates an admin → exits OK", run.code === 0);
    check("...says which database it wrote to", run.stdout.includes('"bastah_test"'));
    const printedPassword = (run.stdout.match(/Password:\s*(\S+)/) || [])[1];
    check("...prints a password", typeof printedPassword === "string" && printedPassword.length >= 16);
    r = await req("POST", "/api/auth/admin/login", { body: { email: "first.admin@test.com", password: printedPassword } });
    check("...and that password logs in on the admin page → 200", r.status === 200 && r.body.user?.role === "admin");

    run = await runCreateAdmin(["first.admin@test.com", "First Admin", "0599999999"]);
    check("same email again → refuses (exit code 1)", run.code === 1 && run.stderr.includes("already exists"));

    run = await runCreateAdmin(["customer@test.com", "Sneaky", "0599999999"]);
    check("an existing CUSTOMER's email → refuses", run.code === 1);
    check("...and that customer is still a customer", (await User.findById(customer._id)).role === "customer");

    run = await runCreateAdmin(["only-an-email@test.com"]);
    check("missing name/phone → refuses with the usage line", run.code === 1 && run.stderr.includes("Usage"));

    run = await runCreateAdmin(["not-an-email", "Bad Email", "0599999999"]);
    check("an invalid email → refuses (same rules as sign-up)", run.code === 1 && run.stderr.includes("A valid email is required"));

    // ================= Admin: PATCH /api/admin/users/:id (edit details) =================
    console.log("\nPATCH /api/admin/users/:id (admin edits name, email, phone)");
    r = await req("POST", "/api/auth/register", {
      body: { name: "Target User", email: "target@test.com", password: "secret123", phone: "0599131313" },
    });
    const targetId = r.body.user.id;
    let targetToken = r.body.token;
    const madeAdmin = await User.findOne({ email: "made.admin@test.com" });
    const portalSeller = await User.findOne({ email: "portal.seller@test.com" });

    // The three new routes sit inside the guarded admin area too.
    for (const [suffix, body] of [
      ["", { name: "X" }],
      ["/password", { newPassword: "hacked123" }],
      ["/status", { status: "suspended", reason: "x" }],
    ]) {
      r = await req("PATCH", `/api/admin/users/${targetId}${suffix}`, { token: customerToken, body });
      check(`PATCH /api/admin/users/:id${suffix} as a customer → 403`, r.status === 403);
    }

    r = await req("PATCH", "/api/admin/users/" + targetId, {
      token: adminToken,
      body: {
        name: "  Target Renamed ",
        email: " NEW.Target@test.com ",
        phone: "0599141414",
        role: "admin",
        status: "suspended",
        password: "hacked123",
      },
    });
    check("admin edits name, email and phone → 200", r.status === 200);
    check(
      "...all three changed (trimmed, email lowercased)",
      r.body.user?.name === "Target Renamed" && r.body.user?.email === "new.target@test.com" && r.body.user?.phone === "0599141414"
    );
    check(
      "...role, status and password in the body are ignored",
      r.body.user?.role === "customer" && r.body.user?.status === "active"
    );

    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "secret123" } });
    check("the user now logs in with the NEW email (same password) → 200", r.status === 200);
    r = await req("POST", "/api/auth/login", { body: { email: "target@test.com", password: "secret123" } });
    check("...the old email no longer works → 401", r.status === 401);
    r = await req("GET", "/api/auth/me", { token: targetToken });
    check("...and the email change did NOT log them out → 200", r.status === 200);

    r = await req("PATCH", "/api/admin/users/" + targetId, { token: adminToken, body: { email: "customer@test.com" } });
    check("an email that belongs to ANOTHER account → 409", r.status === 409 && r.body.error === "Email already registered");
    r = await req("PATCH", "/api/admin/users/" + targetId, { token: adminToken, body: { email: "NEW.TARGET@test.com" } });
    check("re-sending the account's OWN email (other capitals) → 200, not a clash", r.status === 200);
    r = await req("PATCH", "/api/admin/users/" + targetId, { token: adminToken, body: { email: "not-an-email" } });
    check("an invalid email → 400", r.status === 400);
    r = await req("PATCH", "/api/admin/users/" + targetId, { token: adminToken, body: { name: "   " } });
    check("a blank name → 400 'Name is required'", r.status === 400 && r.body.error === "Name is required");
    r = await req("PATCH", "/api/admin/users/not-an-id", { token: adminToken, body: { name: "X" } });
    check("malformed id → 400", r.status === 400 && r.body.error === "Invalid user id");
    r = await req("PATCH", "/api/admin/users/" + FAKE_ID, { token: adminToken, body: { name: "X" } });
    check("unknown id → 404", r.status === 404);
    r = await req("PATCH", "/api/admin/users/" + madeAdmin._id, { token: adminToken, body: { name: "Renamed Admin" } });
    check("an admin can edit ANOTHER admin → 200", r.status === 200 && r.body.user?.name === "Renamed Admin");

    // ================= Admin: PATCH /api/admin/users/:id/password =================
    console.log("\nPATCH /api/admin/users/:id/password (admin sets a new password)");
    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "secret123" } });
    const targetSecondDevice = r.body.token;

    r = await req("PATCH", `/api/admin/users/${targetId}/password`, { token: adminToken, body: { newPassword: "temp4567" } });
    check("admin sets a new password → 200", r.status === 200);
    check("...no token in the reply (it would be the user's, not the admin's)", !("token" in r.body));
    r = await req("GET", "/api/auth/me", { token: targetToken });
    check("...the user's old token → 401 (logged out everywhere)", r.status === 401);
    r = await req("GET", "/api/auth/me", { token: targetSecondDevice });
    check("...their second device too → 401", r.status === 401);
    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "secret123" } });
    check("...the old password → 401", r.status === 401);
    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "temp4567" } });
    check("...the new password → 200", r.status === 200);
    targetToken = r.body.token;

    r = await req("PATCH", `/api/admin/users/${targetId}/password`, { token: adminToken, body: { newPassword: "123" } });
    check("a password under 6 characters → 400", r.status === 400);
    r = await req("PATCH", `/api/admin/users/${targetId}/password`, { token: adminToken, body: {} });
    check("no password → 400 'Password is required'", r.status === 400 && r.body.error === "Password is required");

    r = await req("PATCH", `/api/admin/users/${admin._id}/password`, { token: adminToken, body: { newPassword: "mine12345" } });
    check(
      "an admin setting their OWN password here → 403",
      r.status === 403 && r.body.error === "Change your own password from your account settings"
    );

    r = await req("PATCH", `/api/admin/users/${madeAdmin._id}/password`, { token: adminToken, body: { newPassword: "admin2pass" } });
    check("setting ANOTHER admin's password → 200", r.status === 200);
    r = await req("POST", "/api/auth/admin/login", { body: { email: "made.admin@test.com", password: "admin2pass" } });
    check("...that admin logs in with it → 200", r.status === 200);
    const madeAdminToken = r.body.token;

    // ================= Admin: PATCH /api/admin/users/:id/status =================
    console.log("\nPATCH /api/admin/users/:id/status (suspend / switch back on)");
    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "suspended" } });
    check("suspend without a reason → 400", r.status === 400 && r.body.error === "A reason is required to suspend an account");
    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "suspended", reason: "   " } });
    check("...a reason of only spaces counts as none → 400", r.status === 400);
    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "banned", reason: "x" } });
    check("an unknown status → 400 'Status must be active or suspended'", r.status === 400 && r.body.error === "Status must be active or suspended");
    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "active" } });
    check("switching ON an account that is already on → 409", r.status === 409 && r.body.error === "Account is already active");

    r = await req("PATCH", `/api/admin/users/${targetId}/status`, {
      token: adminToken,
      body: { status: "suspended", reason: "Posting fake reviews" },
    });
    check("suspend with a reason → 200", r.status === 200 && r.body.user?.status === "suspended");
    check("...the reason is saved", r.body.user?.statusReason === "Posting fake reviews");
    check(
      "...with WHEN and WHICH admin",
      typeof r.body.user?.statusChangedAt === "string" && r.body.user?.statusChangedBy === admin._id.toString()
    );

    r = await req("GET", "/api/auth/me", { token: targetToken });
    check("the suspended user's EXISTING token → 403", r.status === 403);
    check("...code 'account_suspended'", r.body.code === "account_suspended");
    check("...and the message shows the reason", r.body.error === "This account is suspended: Posting fake reviews");
    r = await req("GET", "/api/cart", { token: targetToken });
    check("...on every route, not only /me (the cart) → 403", r.status === 403 && r.body.code === "account_suspended");

    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "temp4567" } });
    check("logging in, right password → 403 'account_suspended'", r.status === 403 && r.body.code === "account_suspended");
    check("...with the reason and no token", r.body.error === "This account is suspended: Posting fake reviews" && !("token" in r.body));
    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "wrong-one" } });
    check("logging in, WRONG password → the usual 401 (a stranger learns nothing)", r.status === 401 && !("code" in r.body));

    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "suspended", reason: "again" } });
    check("suspending it again → 409 'Account is already suspended'", r.status === 409 && r.body.error === "Account is already suspended");

    r = await req("GET", "/api/admin/users/" + targetId, { token: adminToken });
    check("the admin's user details show the status and the reason", r.body.user?.status === "suspended" && r.body.user?.statusReason === "Posting fake reviews");

    // ?status= on the admin list. An account saved before `status` existed has
    // NOTHING stored; it must still count as active.
    await User.collection.insertOne({
      name: "No Status Stored",
      email: "nostatus@test.com",
      phone: "0599000003",
      role: "customer",
      passwordHash: realHash,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    check(
      "(setup) the old-style account really has no status stored",
      (await User.collection.findOne({ email: "nostatus@test.com" })).status === undefined
    );
    r = await req("GET", "/api/admin/users?status=suspended", { token: adminToken });
    check(
      "?status=suspended → only suspended accounts, including ours",
      r.status === 200 && r.body.users.every((u) => u.status === "suspended") && r.body.users.some((u) => u.id === targetId)
    );
    r = await req("GET", "/api/admin/users?status=active&q=nostatus", { token: adminToken });
    check("?status=active also finds an account with NO status stored", r.body.total === 1 && r.body.users[0].status === "active");
    r = await req("GET", "/api/admin/users?status=active", { token: adminToken });
    check("?status=active never lists a suspended account", r.body.users.every((u) => u.status === "active"));
    r = await req("GET", "/api/admin/users?status=banned", { token: adminToken });
    check("?status=banned → 400 'Invalid status'", r.status === 400 && r.body.error === "Invalid status");

    r = await req("PATCH", `/api/admin/users/${targetId}/status`, { token: adminToken, body: { status: "active" } });
    check("switch the account back on → 200", r.status === 200 && r.body.user?.status === "active");
    check("...the reason is cleared", r.body.user?.statusReason === null);
    r = await req("GET", "/api/auth/me", { token: targetToken });
    check("...their SAME token works again (suspending paused the account)", r.status === 200);
    r = await req("POST", "/api/auth/login", { body: { email: "new.target@test.com", password: "temp4567" } });
    check("...and they can log in again → 200", r.status === 200);

    r = await req("PATCH", `/api/admin/users/${admin._id}/status`, { token: adminToken, body: { status: "suspended", reason: "x" } });
    check("an admin suspending THEMSELVES → 403", r.status === 403 && r.body.error === "You can't change your own status");

    // Sellers and other admins can be suspended too.
    r = await req("PATCH", `/api/admin/users/${portalSeller._id}/status`, {
      token: adminToken,
      body: { status: "suspended", reason: "Fake prices" },
    });
    check("suspend a SELLER → 200", r.status === 200);
    r = await req("GET", "/api/orders/incoming", { token: portalTokens.seller });
    check("...their seller pages are refused → 403 account_suspended", r.status === 403 && r.body.code === "account_suspended");
    r = await req("PATCH", `/api/admin/users/${portalSeller._id}/status`, { token: adminToken, body: { status: "active" } });
    r = await req("GET", "/api/orders/incoming", { token: portalTokens.seller });
    check("...switched back on → 200 again", r.status === 200);

    r = await req("PATCH", `/api/admin/users/${madeAdmin._id}/status`, {
      token: adminToken,
      body: { status: "suspended", reason: "Left the team" },
    });
    check("suspend ANOTHER admin → 200", r.status === 200);
    r = await req("GET", "/api/admin/users", { token: madeAdminToken });
    check("...they're locked out of the admin area → 403 account_suspended", r.status === 403 && r.body.code === "account_suspended");
    r = await req("PATCH", `/api/admin/users/${madeAdmin._id}/status`, { token: adminToken, body: { status: "active" } });
    check("...switched back on → 200", r.status === 200);

    const noStatus = await User.findOne({ email: "nostatus@test.com" });
    r = await req("PATCH", `/api/admin/users/${noStatus._id}/status`, {
      token: adminToken,
      body: { status: "suspended", reason: "Spam" },
    });
    check("an account with NO status stored can be suspended (it counts as active) → 200", r.status === 200);

    // ================= Rate limiting (limits set small at the top: 3 and 12) =================
    console.log("\nRate limiting: failed logins per IP + email");
    for (const email of ["limit.user@test.com", "limit.other@test.com"]) {
      await req("POST", "/api/auth/register", {
        body: { name: "Limit Test", email, password: "secret123", phone: "0599151515" },
      });
    }
    const loginAt = (ip, email, password, page = "/api/auth/login") =>
      req("POST", page, { ip, body: { email, password } });

    // Scenario A: one computer guesses the password of ONE account.
    const ipA = "198.51.100.1";
    let fails = [];
    for (let i = 0; i < 3; i++) fails.push((await loginAt(ipA, "limit.user@test.com", "wrong-" + i)).status);
    check("3 wrong passwords → 401 each (still allowed)", fails.every((s) => s === 401));
    r = await loginAt(ipA, "limit.user@test.com", "wrong-4");
    check("the 4th wrong password → 429", r.status === 429);
    check("...code 'too_many_attempts' with a clear message", r.body.code === "too_many_attempts" && /wait 15 minutes/.test(r.body.error));
    check("...and a Retry-After header telling the app how long to wait", Number(r.headers.get("retry-after")) > 0);
    r = await loginAt(ipA, "limit.user@test.com", "secret123");
    check("while blocked, even the RIGHT password → 429 (no more guessing)", r.status === 429);

    r = await loginAt(ipA, "limit.other@test.com", "secret123");
    check("someone ELSE on the same IP (another email) logs in fine → 200", r.status === 200);
    r = await loginAt(ipA, "limit.other@test.com", "wrong-x");
    check("...and still gets normal 401s, not the other person's block", r.status === 401);
    r = await loginAt("198.51.100.2", "limit.user@test.com", "secret123");
    check("the blocked account from a DIFFERENT IP → 200 (the block is per IP + email)", r.status === 200);

    // Scenario B: the three login pages share one counter.
    const ipB = "198.51.100.3";
    await loginAt(ipB, "limit.other@test.com", "wrong-1", "/api/auth/login");
    await loginAt(ipB, "limit.other@test.com", "wrong-2", "/api/auth/seller/login");
    await loginAt(ipB, "limit.other@test.com", "wrong-3", "/api/auth/admin/login");
    r = await loginAt(ipB, "limit.other@test.com", "wrong-4", "/api/auth/login");
    check("1 wrong guess on each of the 3 login pages, then a 4th → 429 (switching pages gives no extra tries)", r.status === 429);

    // Scenario C: only WRONG PASSWORDS use up tries.
    const ipC = "198.51.100.4";
    let ok = [];
    for (let i = 0; i < 4; i++) ok.push((await loginAt(ipC, "limit.user@test.com", "secret123")).status);
    check("4 successful logins in a row → all 200 (successes don't count)", ok.every((s) => s === 200));
    r = await loginAt(ipC, "limit.user@test.com", "secret123", "/api/auth/seller/login");
    check("right password on the wrong page → 403, and it doesn't count", r.status === 403);
    r = await req("POST", "/api/auth/login", { ip: ipC, body: { email: "limit.user@test.com" } });
    check("a form mistake (no password) → 400, and it doesn't count", r.status === 400);
    fails = [];
    for (let i = 0; i < 3; i++) fails.push((await loginAt(ipC, "limit.user@test.com", "wrong-" + i)).status);
    check("...so 3 real wrong guesses are still allowed → 401 each", fails.every((s) => s === 401));
    r = await loginAt(ipC, "limit.user@test.com", "wrong-4");
    check("...and the 4th → 429", r.status === 429);

    console.log("\nRate limiting: all sign-up/login requests per IP");
    const ipD = "198.51.100.5";
    let codes = [];
    for (let i = 0; i < 6; i++) codes.push((await req("POST", "/api/auth/register", { ip: ipD, body: {} })).status);
    for (let i = 0; i < 6; i++) codes.push((await req("POST", "/api/auth/seller/register", { ip: ipD, body: {} })).status);
    check("12 sign-up requests from one IP → all answered normally (400, bad forms)", codes.every((s) => s === 400));
    r = await loginAt(ipD, "limit.other@test.com", "secret123");
    check("the 13th request from that IP (a login) → 429", r.status === 429);
    check("...code 'too_many_requests'", r.body.code === "too_many_requests");
    r = await req("GET", "/api/categories", { ip: ipD });
    check("...but the rest of the app still works for that IP → 200", r.status === 200);
    r = await loginAt("198.51.100.6", "limit.other@test.com", "secret123");
    check("another IP is unaffected → 200", r.status === 200);

    console.log("\nTrust proxy: the IP the server sees");
    r = await req("GET", "/api/health/ip", { ip: "203.0.113.7" });
    check("GET /api/health/ip shows the visitor's IP from X-Forwarded-For", r.status === 200 && r.body.ip === "203.0.113.7");
    check("...plus the raw forwarded chain and the hops setting, for checking Render", r.body.forwardedFor === "203.0.113.7" && r.body.trustProxyHops === 1);
    // express-rate-limit checks its own setup and prints a warning (an error
    // object with a code starting "ERR_ERL_") if something is wrong, e.g. the
    // IP handling. It keeps working, so a mistake would go unnoticed without
    // this check.
    check(
      "the rate limiter printed NO configuration warnings",
      !errorLog.some((args) => args.some((a) => String(a?.code || "").startsWith("ERR_ERL")))
    );

    // ================= Products: POST /api/products =================
    console.log("\nPOST /api/products");

    r = await req("POST", "/api/products", { body: { name: "x", nameAr: "x", category: FAKE_ID } });
    check("no token → 401", r.status === 401);

    r = await req("POST", "/api/products", {
      token: customerToken,
      body: { name: "x", nameAr: "x", category: category.id },
    });
    check("customer role → 403", r.status === 403);

    r = await req("POST", "/api/products", {
      token: sellerToken,
      body: { name: "Sugar", category: category.id },
    });
    check("missing nameAr → 400", r.status === 400);

    r = await req("POST", "/api/products", {
      token: sellerToken,
      body: { name: "Sugar", nameAr: "سكر", category: "abc" },
    });
    check("invalid category id → 400", r.status === 400 && r.body.error === "Invalid category id");

    r = await req("POST", "/api/products", {
      token: sellerToken,
      body: { name: "Sugar", nameAr: "سكر", category: FAKE_ID },
    });
    check("category not found → 400", r.status === 400 && r.body.error === "Category not found");

    r = await req("POST", "/api/products", {
      token: sellerToken,
      body: { name: "Sugar", nameAr: "سكر", category: category.id, unit: "kg" },
    });
    check("valid → 201", r.status === 201);
    check("returns product with category populated", r.body?.product?.category?.name === "Grocery");
    check(
      "a new product starts on the placeholder image",
      r.body?.product?.imageUrl === "/images/products/default.jpg"
    );
    const productId = r.body?.product?._id;

    // imageUrl is NOT in the create whitelist, so a client can't point it at an
    // arbitrary URL. zod strips it and the schema default applies.
    r = await req("POST", "/api/products", {
      token: sellerToken,
      body: { name: "Rice", nameAr: "أرز", category: category.id, imageUrl: "https://evil.example/x.png" },
    });
    check(
      "a client-sent imageUrl is ignored → still the placeholder",
      r.status === 201 && r.body?.product?.imageUrl === "/images/products/default.jpg"
    );
    // Remove it again: the browse tests below count on "Sugar" being the only product.
    await Product.deleteOne({ _id: r.body?.product?._id });

    // ============ Listings: POST /api/shops/:shopId/listings ============
    console.log("\nPOST /api/shops/:shopId/listings");

    r = await req("POST", `/api/shops/${shopA.id}/listings`, {
      token: sellerToken,
      body: { product: productId, price: 5 },
    });
    check("create in shop A (price 5) → 201", r.status === 201);
    check("inStock defaults to true", r.body?.listing?.inStock === true);
    check("product populated in response", r.body?.listing?.product?.name === "Sugar");

    r = await req("POST", `/api/shops/${shopB.id}/listings`, {
      token: sellerToken,
      body: { product: productId, price: 6, inStock: true },
    });
    check("same product in shop B (price 6) → 201", r.status === 201);
    const shopBListingId = r.body?.listing?._id; // used by the update/delete tests

    r = await req("POST", `/api/shops/${shopA.id}/listings`, {
      token: sellerToken,
      body: { product: productId, price: 7 },
    });
    check("duplicate (same shop+product) → 409", r.status === 409);

    r = await req("POST", "/api/shops/abc/listings", {
      token: sellerToken,
      body: { product: productId, price: 5 },
    });
    check("invalid shop id → 400", r.status === 400 && r.body.error === "Invalid shop id");

    r = await req("POST", `/api/shops/${FAKE_ID}/listings`, {
      token: sellerToken,
      body: { product: productId, price: 5 },
    });
    check("shop not found → 404", r.status === 404);

    r = await req("POST", `/api/shops/${otherShop.id}/listings`, {
      token: sellerToken,
      body: { product: productId, price: 5 },
    });
    check("seller adding to a shop they don't own → 403", r.status === 403);

    r = await req("POST", `/api/shops/${shopA.id}/listings`, {
      token: sellerToken,
      body: { product: "abc", price: 5 },
    });
    check("invalid product id → 400", r.status === 400 && r.body.error === "Invalid product id");

    r = await req("POST", `/api/shops/${shopA.id}/listings`, {
      token: sellerToken,
      body: { product: FAKE_ID, price: 5 },
    });
    check("product not found → 400", r.status === 400 && r.body.error === "Product not found");

    r = await req("POST", `/api/shops/${shopB.id}/listings`, {
      token: sellerToken,
      body: { product: productId, price: -1 },
    });
    check("negative price → 400", r.status === 400);

    r = await req("POST", `/api/shops/${shopB.id}/listings`, {
      token: sellerToken,
      body: { product: productId },
    });
    check("missing price → 400", r.status === 400);

    r = await req("POST", `/api/shops/${otherShop.id}/listings`, {
      token: adminToken,
      body: { product: productId, price: 9 },
    });
    check("admin can add to any shop → 201", r.status === 201);
    const otherShopListingId = r.body?.listing?._id; // owned by otherSeller

    // ================= Update: PATCH /api/listings/:id =================
    console.log("\nPATCH /api/listings/:id");

    r = await req("PATCH", `/api/listings/${shopBListingId}`, { body: { price: 8 } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", `/api/listings/${shopBListingId}`, {
      token: customerToken,
      body: { price: 8 },
    });
    check("customer role → 403", r.status === 403);

    r = await req("PATCH", "/api/listings/abc", { token: sellerToken, body: { price: 8 } });
    check("invalid listing id → 400", r.status === 400 && r.body.error === "Invalid listing id");

    r = await req("PATCH", `/api/listings/${FAKE_ID}`, { token: sellerToken, body: { price: 8 } });
    check("listing not found → 404", r.status === 404);

    r = await req("PATCH", `/api/listings/${otherShopListingId}`, {
      token: sellerToken,
      body: { price: 8 },
    });
    check("editing another seller's listing → 403", r.status === 403);

    r = await req("PATCH", `/api/listings/${shopBListingId}`, {
      token: sellerToken,
      body: { price: -1 },
    });
    check("negative price → 400", r.status === 400);

    r = await req("PATCH", `/api/listings/${shopBListingId}`, {
      token: sellerToken,
      body: { price: 8, inStock: false },
    });
    check("update price + inStock → 200", r.status === 200);
    check("price updated to 8", r.body?.listing?.price === 8);
    check("inStock updated to false", r.body?.listing?.inStock === false);

    r = await req("PATCH", `/api/listings/${shopBListingId}`, {
      token: sellerToken,
      body: { shop: shopA.id, product: FAKE_ID, price: 10 },
    });
    check("shop/product in body are ignored → 200", r.status === 200);
    check("shop unchanged (still shop B)", String(r.body?.listing?.shop) === String(shopB.id));
    check("product unchanged", String(r.body?.listing?.product?._id) === String(productId));

    // ================= Delete: DELETE /api/listings/:id =================
    console.log("\nDELETE /api/listings/:id");

    r = await req("DELETE", `/api/listings/${shopBListingId}`);
    check("no token → 401", r.status === 401);

    r = await req("DELETE", "/api/listings/abc", { token: sellerToken });
    check("invalid listing id → 400", r.status === 400);

    r = await req("DELETE", `/api/listings/${FAKE_ID}`, { token: sellerToken });
    check("listing not found → 404", r.status === 404);

    r = await req("DELETE", `/api/listings/${otherShopListingId}`, { token: sellerToken });
    check("deleting another seller's listing → 403", r.status === 403);

    r = await req("DELETE", `/api/listings/${shopBListingId}`, { token: sellerToken });
    check("delete own listing → 200", r.status === 200);

    r = await req("DELETE", `/api/listings/${shopBListingId}`, { token: sellerToken });
    check("deleting it again → 404 (it's really gone)", r.status === 404);

    // =========== A shop's products: GET /api/shops/:shopId/products ===========
    console.log("\nGET /api/shops/:shopId/products");

    // Public — no token needed. Shop A still has its sugar listing (price 5).
    r = await req("GET", `/api/shops/${shopA.id}/products`);
    check("public (no token) → 200", r.status === 200);
    check("returns an array of listings", Array.isArray(r.body?.listings));
    const sugarListing = r.body?.listings?.find((l) => l.product?.name === "Sugar");
    check("listing carries its product, populated", sugarListing?.product?.nameAr === "سكر");
    check("listing carries price and inStock", sugarListing?.price === 5 && sugarListing?.inStock === true);

    // Shop B's only listing was deleted above, so it has none now.
    r = await req("GET", `/api/shops/${shopB.id}/products`);
    check("shop with no listings → 200 with []", r.status === 200 && Array.isArray(r.body.listings) && r.body.listings.length === 0);

    r = await req("GET", "/api/shops/abc/products");
    check("invalid shop id → 400", r.status === 400 && r.body.error === "Invalid shop id");

    r = await req("GET", `/api/shops/${FAKE_ID}/products`);
    check("shop not found → 404", r.status === 404);

    r = await req("GET", `/api/shops/${inactiveShop.id}/products`);
    check("inactive shop is hidden → 404", r.status === 404);

    // ================= Browse: GET /api/products =================
    console.log("\nGET /api/products (browse, paginated)");

    // So far only "Sugar" exists. Add 4 more directly so we have 5 products to
    // page through with known totals.
    for (const n of ["Rice", "Salt", "Flour", "Tea"]) {
      await Product.create({ name: n, nameAr: n, category: category._id });
    }

    r = await req("GET", "/api/products?limit=2");
    check("limit=2 → 2 products", Array.isArray(r.body?.products) && r.body.products.length === 2);
    check("echoes page=1, limit=2", r.body?.page === 1 && r.body?.limit === 2);
    check("total counts ALL products (5)", r.body?.total === 5);
    check(
      "category populated with name/nameAr only (no slug)",
      !!r.body.products[0]?.category?.name && r.body.products[0]?.category?.slug === undefined
    );

    r = await req("GET", "/api/products?page=3&limit=2");
    check("page 3 of limit 2 → 1 leftover product", r.body?.products?.length === 1 && r.body?.page === 3);

    r = await req("GET", "/api/products?limit=999");
    check("limit clamped to 50 (all 5 returned)", r.body?.limit === 50 && r.body?.products?.length === 5);

    // ================= Details: GET /api/products/:id =================
    console.log("\nGET /api/products/:id");

    r = await req("GET", `/api/products/${productId}`);
    check("valid id → 200 with category populated", r.status === 200 && r.body?.product?.category?.name === "Grocery");

    r = await req("GET", "/api/products/abc");
    check("invalid id → 400", r.status === 400 && r.body.error === "Invalid product id");

    r = await req("GET", `/api/products/${FAKE_ID}`);
    check("missing product → 404", r.status === 404);

    // ============ Comparison: GET /api/products/:id/listings ============
    console.log("\nGET /api/products/:id/listings (price comparison)");

    // List ONE product in three shops: active @5, active @3, and INACTIVE @1.
    // Expected: only the two active shops appear, ordered 3 then 5 — and the
    // inactive shop's cheaper price (1) must NOT sneak in.
    const cmpProduct = await Product.create({ name: "Compare Oil", nameAr: "زيت مقارنة", category: category._id });
    await Listing.create({ shop: shopA._id, product: cmpProduct._id, price: 5 });
    await Listing.create({ shop: shopB._id, product: cmpProduct._id, price: 3 });
    await Listing.create({ shop: inactiveShop._id, product: cmpProduct._id, price: 1 });

    r = await req("GET", `/api/products/${cmpProduct.id}/listings`);
    check("→ 200", r.status === 200);
    check("product summary included", r.body?.product?.name === "Compare Oil");
    check("only active shops' listings (2 of 3)", r.body?.listings?.length === 2);
    check("sorted cheapest first (3 then 5)", r.body?.listings?.[0]?.price === 3 && r.body?.listings?.[1]?.price === 5);
    check("inactive shop's cheaper price (1) excluded", !r.body.listings.some((l) => l.price === 1));
    check("shop carries safe public fields", !!r.body.listings[0]?.shop?.name && r.body.listings[0]?.shop?.phone !== undefined);
    check("no owner/isActive leaked on shop", r.body.listings[0]?.shop?.owner === undefined && r.body.listings[0]?.shop?.isActive === undefined);

    const lonelyProduct = await Product.create({ name: "Lonely Product", nameAr: "منتج وحيد", category: category._id });
    r = await req("GET", `/api/products/${lonelyProduct.id}/listings`);
    check("product nobody lists → 200 with []", r.status === 200 && Array.isArray(r.body.listings) && r.body.listings.length === 0);

    r = await req("GET", "/api/products/abc/listings");
    check("invalid id → 400", r.status === 400 && r.body.error === "Invalid product id");

    r = await req("GET", `/api/products/${FAKE_ID}/listings`);
    check("missing product → 404", r.status === 404);

    // ================= Search: GET /api/products/search =================
    console.log("\nGET /api/products/search");

    // Add a second category + a product in it, so category filtering separates
    // things (until now every product was in "Grocery").
    const cat2 = await Category.create({ name: "Electronics", nameAr: "إلكترونيات", slug: "electronics-test" });
    await Product.create({ name: "Phone Charger", nameAr: "شاحن هاتف", category: cat2._id });

    r = await req("GET", "/api/products/search?q=sug");
    check(
      "q=sug finds Sugar (partial, case-insensitive)",
      r.status === 200 &&
        r.body.products.some((p) => p.name === "Sugar") &&
        r.body.products.every((p) => /sug/i.test(p.name) || /sug/i.test(p.nameAr))
    );

    r = await req("GET", "/api/products/search?q=" + encodeURIComponent("("));
    check("q='(' does not crash (regex escaped) → 200", r.status === 200);

    r = await req("GET", `/api/products/search?category=${cat2._id}`);
    check(
      "filter by category → only that category's product",
      r.body?.total === 1 && r.body.products[0]?.name === "Phone Charger"
    );

    r = await req("GET", "/api/products/search?category=abc");
    check("bad category id → 400", r.status === 400 && r.body.error === "Invalid category id");

    r = await req("GET", "/api/products/search?sort=bogus");
    check("unknown sort falls back (200, not 500)", r.status === 200);

    r = await req("GET", "/api/products/search?sort=name&limit=50");
    const names = (r.body?.products || []).map((p) => p.name);
    let ascending = names.length > 1;
    for (let i = 1; i < names.length; i++) if (names[i] < names[i - 1]) ascending = false;
    check("sort=name returns A→Z order", ascending);

    r = await req("GET", `/api/products/search?q=charg&category=${cat2._id}`);
    check(
      "combined q + category narrows to Phone Charger",
      r.body?.total === 1 && r.body.products[0]?.name === "Phone Charger"
    );

    r = await req("GET", "/api/products/search?limit=2");
    check("pagination echoes in search", r.body?.limit === 2 && r.body?.products?.length === 2);

    // Proves the route ordering: /search reached searchProducts, not /:id
    // (if /:id had captured it, "search" would be an invalid id → 400).
    r = await req("GET", "/api/products/search");
    check("/search resolves to search, not /:id", r.status === 200 && Array.isArray(r.body?.products));

    // ============ Reviews: POST /api/shops/:shopId/reviews ============
    console.log("\nPOST /api/shops/:shopId/reviews");

    r = await req("POST", `/api/shops/${shopA.id}/reviews`, { body: { rating: 5 } });
    check("no token → 401", r.status === 401);

    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: sellerToken,
      body: { rating: 5 },
    });
    check("non-customer (seller) → 403", r.status === 403);

    r = await req("POST", "/api/shops/abc/reviews", {
      token: customerToken,
      body: { rating: 5 },
    });
    check("invalid shop id → 400", r.status === 400 && r.body.error === "Invalid shop id");

    r = await req("POST", `/api/shops/${FAKE_ID}/reviews`, {
      token: customerToken,
      body: { rating: 5 },
    });
    check("shop not found → 404", r.status === 404);

    r = await req("POST", `/api/shops/${inactiveShop.id}/reviews`, {
      token: customerToken,
      body: { rating: 5 },
    });
    check("inactive shop is hidden → 404", r.status === 404);

    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customerToken,
      body: { rating: 6 },
    });
    check("rating above 5 → 400", r.status === 400);

    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customerToken,
      body: { rating: 3.5 },
    });
    check("non-integer rating → 400", r.status === 400);

    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customerToken,
      body: { comment: "no stars" },
    });
    check("missing rating → 400", r.status === 400);

    // Both customers have bought from shop A, so they may review it (Step 19.4).
    const step7Passes = [
      await completedOrderFor(customer._id, shopA._id),
      await completedOrderFor(customer2._id, shopA._id),
    ];

    // Customer 1 posts a valid 5-star review on shop A.
    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customerToken,
      body: { rating: 5, comment: "Great shop" },
    });
    check("customer posts review → 201", r.status === 201);
    check("returns the review with rating 5", r.body?.review?.rating === 5);
    const review1Id = r.body?.review?._id; // customer 1's review, used in Slice 4

    // Shop A's cached rating should now reflect that one review.
    r = await req("GET", `/api/shops/${shopA.id}`);
    check("shop ratingCount is now 1", r.body?.shop?.ratingCount === 1);
    check("shop ratingAvg is now 5", r.body?.shop?.ratingAvg === 5);

    // Same customer, same shop, again → blocked by the unique index.
    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customerToken,
      body: { rating: 4 },
    });
    check("same customer reviews same shop again → 409", r.status === 409);

    // A DIFFERENT customer reviews the same shop with 2 stars.
    r = await req("POST", `/api/shops/${shopA.id}/reviews`, {
      token: customer2Token,
      body: { rating: 2 },
    });
    check("second customer's review → 201", r.status === 201);
    const review2Id = r.body?.review?._id; // customer 2's review, used in Slice 4

    // Average of 5 and 2 is 3.5, across 2 reviews.
    r = await req("GET", `/api/shops/${shopA.id}`);
    check("two reviews → ratingCount 2", r.body?.shop?.ratingCount === 2);
    check("two reviews (5,2) → ratingAvg 3.5", r.body?.shop?.ratingAvg === 3.5);
    await dropOrders(...step7Passes);

    // ============ Reviews: GET /api/shops/:shopId/reviews ============
    console.log("\nGET /api/shops/:shopId/reviews");

    // Public — no token needed. Shop A has 2 reviews now.
    r = await req("GET", `/api/shops/${shopA.id}/reviews`);
    check("public (no token) → 200", r.status === 200);
    check("returns both reviews", Array.isArray(r.body?.reviews) && r.body.reviews.length === 2);
    check("total echoed as 2", r.body?.total === 2);
    // Newest first: customer2's review (rating 2) was posted last.
    check("newest first (rating 2 leads)", r.body?.reviews?.[0]?.rating === 2);
    check("author populated with name", r.body?.reviews?.[0]?.author?.name === "Second Customer");
    check("author email NOT leaked", r.body?.reviews?.[0]?.author?.email === undefined);

    // Shop B has no reviews.
    r = await req("GET", `/api/shops/${shopB.id}/reviews`);
    check("shop with no reviews → 200 with []", r.status === 200 && Array.isArray(r.body.reviews) && r.body.reviews.length === 0);

    // Pagination behaves like the product endpoints.
    r = await req("GET", `/api/shops/${shopA.id}/reviews?limit=1`);
    check("limit=1 → 1 review, total still 2", r.body?.reviews?.length === 1 && r.body?.total === 2);

    r = await req("GET", "/api/shops/abc/reviews");
    check("invalid shop id → 400", r.status === 400 && r.body.error === "Invalid shop id");

    r = await req("GET", `/api/shops/${FAKE_ID}/reviews`);
    check("shop not found → 404", r.status === 404);

    // ============ Reviews: PATCH /api/reviews/:id ============
    console.log("\nPATCH /api/reviews/:id");
    // State here: shop A has review1 (customer1, rating 5) + review2 (customer2,
    // rating 2); ratingAvg 3.5, ratingCount 2.

    r = await req("PATCH", `/api/reviews/${review1Id}`, { body: { rating: 3 } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", "/api/reviews/abc", { token: customerToken, body: { rating: 3 } });
    check("invalid review id → 400", r.status === 400 && r.body.error === "Invalid review id");

    r = await req("PATCH", `/api/reviews/${FAKE_ID}`, { token: customerToken, body: { rating: 3 } });
    check("review not found → 404", r.status === 404);

    r = await req("PATCH", `/api/reviews/${review1Id}`, {
      token: customer2Token,
      body: { rating: 1 },
    });
    check("editing someone else's review → 403", r.status === 403);

    r = await req("PATCH", `/api/reviews/${review1Id}`, {
      token: customerToken,
      body: { rating: 9 },
    });
    check("rating out of range → 400", r.status === 400);

    // Author lowers their own rating from 5 to 3.
    r = await req("PATCH", `/api/reviews/${review1Id}`, {
      token: customerToken,
      body: { rating: 3 },
    });
    check("author edits own review → 200", r.status === 200);
    check("rating updated to 3", r.body?.review?.rating === 3);

    // Shop average must re-sync: (3 + 2) / 2 = 2.5.
    r = await req("GET", `/api/shops/${shopA.id}`);
    check("edit re-syncs shop average to 2.5", r.body?.shop?.ratingAvg === 2.5);
    check("ratingCount still 2 after edit", r.body?.shop?.ratingCount === 2);

    // ============ Reviews: DELETE /api/reviews/:id ============
    console.log("\nDELETE /api/reviews/:id");

    r = await req("DELETE", `/api/reviews/${review2Id}`);
    check("no token → 401", r.status === 401);

    r = await req("DELETE", "/api/reviews/abc", { token: customerToken });
    check("invalid review id → 400", r.status === 400);

    r = await req("DELETE", `/api/reviews/${FAKE_ID}`, { token: customerToken });
    check("review not found → 404", r.status === 404);

    r = await req("DELETE", `/api/reviews/${review1Id}`, { token: customer2Token });
    check("deleting someone else's review (not admin) → 403", r.status === 403);

    // customer2 deletes their OWN review (rating 2). Shop A now has only review1
    // (rating 3): average 3, count 1.
    r = await req("DELETE", `/api/reviews/${review2Id}`, { token: customer2Token });
    check("author deletes own review → 200", r.status === 200);

    r = await req("GET", `/api/shops/${shopA.id}`);
    check("delete re-syncs: ratingCount 1", r.body?.shop?.ratingCount === 1);
    check("delete re-syncs: ratingAvg 3", r.body?.shop?.ratingAvg === 3);

    // An ADMIN deletes review1 (customer1's) — the LAST review on shop A.
    r = await req("DELETE", `/api/reviews/${review1Id}`, { token: adminToken });
    check("admin deletes another user's review → 200", r.status === 200);

    // Removing the last review returns the shop cleanly to 0 / 0.
    r = await req("GET", `/api/shops/${shopA.id}`);
    check("last review gone → ratingCount 0", r.body?.shop?.ratingCount === 0);
    check("last review gone → ratingAvg 0", r.body?.shop?.ratingAvg === 0);

    // ======================= Cart fixtures ==========================
    // A couple of real, ACTIVE listings in two DIFFERENT shops, so the cart tests
    // can prove that items from multiple shops coexist. Created directly (we've
    // already tested the listing endpoints above).
    const cartProductA = await Product.create({
      name: "Cart Milk",
      nameAr: "حليب",
      category: category._id,
      unit: "L",
    });
    const cartProductB = await Product.create({
      name: "Cart Bread",
      nameAr: "خبز",
      category: category._id,
      unit: "piece",
    });
    // shopA is active; otherShop is active — two different shops.
    const cartListingA = await Listing.create({
      shop: shopA._id,
      product: cartProductA._id,
      price: 10,
    });
    const cartListingB = await Listing.create({
      shop: otherShop._id,
      product: cartProductB._id,
      price: 4,
    });

    // ================= Cart: GET /api/cart =================
    console.log("\nGET /api/cart");

    r = await req("GET", "/api/cart");
    check("no token → 401", r.status === 401);

    r = await req("GET", "/api/cart", { token: sellerToken });
    check("non-customer (seller) → 403", r.status === 403);

    // `customer` has never touched their cart → no cart document yet. That's an
    // empty cart (200), NOT a 404.
    r = await req("GET", "/api/cart", { token: customerToken });
    check("new customer with no cart → 200", r.status === 200);
    check("empty cart shape { cart: { items: [] } }", Array.isArray(r.body?.cart?.items) && r.body.cart.items.length === 0);

    // Seed a THROWAWAY customer's cart directly (one item, qty 2) to prove the
    // populated read shape without needing the POST endpoint (that's Slice 3).
    const seedCustomer = await User.create({
      name: "Seed Customer",
      email: "seed@test.com",
      passwordHash: "x",
      role: "customer",
    });
    const seedCustomerToken = tokenFor(seedCustomer);
    await Cart.create({
      customer: seedCustomer._id,
      items: [{ listing: cartListingA._id, quantity: 2 }],
    });

    r = await req("GET", "/api/cart", { token: seedCustomerToken });
    check("seeded cart → 200", r.status === 200);
    check("cart has 1 item with quantity 2", r.body?.cart?.items?.length === 1 && r.body.cart.items[0].quantity === 2);
    const seedItem = r.body?.cart?.items?.[0];
    check("item shows the LIVE listing price (10)", seedItem?.listing?.price === 10);
    check("item's product populated (name/nameAr)", seedItem?.listing?.product?.name === "Cart Milk" && seedItem?.listing?.product?.nameAr === "حليب");
    check("item's shop populated with safe fields", seedItem?.listing?.shop?.name === "Shop A" && seedItem?.listing?.shop?.phone !== undefined);
    check("no owner leaked on the shop", seedItem?.listing?.shop?.owner === undefined);

    // ================= Cart: POST /api/cart/items =================
    console.log("\nPOST /api/cart/items");
    // `customer` still has no cart (the GET above didn't create one). We build it
    // up here. Helper to find a line by its product name in the returned cart.
    const findItem = (body, name) =>
      body?.cart?.items?.find((i) => i.listing?.product?.name === name);

    r = await req("POST", "/api/cart/items", { body: { listing: cartListingA.id } });
    check("no token → 401", r.status === 401);

    r = await req("POST", "/api/cart/items", {
      token: sellerToken,
      body: { listing: cartListingA.id },
    });
    check("non-customer (seller) → 403", r.status === 403);

    r = await req("POST", "/api/cart/items", { token: customerToken, body: {} });
    check("missing listing → 400", r.status === 400);

    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: "abc" },
    });
    check("invalid listing id → 400", r.status === 400 && r.body.error === "Invalid listing id");

    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: FAKE_ID },
    });
    check("listing not found → 400 (not a 500)", r.status === 400 && r.body.error === "Listing not found");

    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingA.id, quantity: 0 },
    });
    check("quantity 0 → 400", r.status === 400);

    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingA.id, quantity: 1.5 },
    });
    check("non-integer quantity → 400", r.status === 400);

    // First add of listing A (no quantity → defaults to 1). Creates the cart.
    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingA.id },
    });
    check("add listing A → 201", r.status === 201);
    check("cart now has 1 item", r.body?.cart?.items?.length === 1);
    check("listing A quantity is 1", findItem(r.body, "Cart Milk")?.quantity === 1);
    check("item shows live price (10)", findItem(r.body, "Cart Milk")?.listing?.price === 10);

    // Add the SAME listing again with no quantity → quantity ADDS (1 → 2).
    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingA.id },
    });
    check("re-add same listing → still 1 item (no duplicate line)", r.body?.cart?.items?.length === 1);
    check("quantity incremented to 2", findItem(r.body, "Cart Milk")?.quantity === 2);

    // Add the same listing with quantity 3 → adds again (2 → 5).
    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingA.id, quantity: 3 },
    });
    check("adding quantity 3 → total 5", findItem(r.body, "Cart Milk")?.quantity === 5);

    // Add listing B, which is in a DIFFERENT shop → both items coexist.
    r = await req("POST", "/api/cart/items", {
      token: customerToken,
      body: { listing: cartListingB.id },
    });
    check("add listing from another shop → 2 items", r.body?.cart?.items?.length === 2);
    check("both shops represented", findItem(r.body, "Cart Milk")?.listing?.shop?.name === "Shop A" && findItem(r.body, "Cart Bread")?.listing?.shop?.name === "Other Shop");
    check("listing B shows its own live price (4)", findItem(r.body, "Cart Bread")?.listing?.price === 4);

    // ============ Cart: PATCH /api/cart/items/:listingId ============
    console.log("\nPATCH /api/cart/items/:listingId");
    // State: customer's cart = Cart Milk x5, Cart Bread x1.

    r = await req("PATCH", `/api/cart/items/${cartListingA.id}`, { body: { quantity: 2 } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", `/api/cart/items/${cartListingA.id}`, {
      token: sellerToken,
      body: { quantity: 2 },
    });
    check("non-customer (seller) → 403", r.status === 403);

    r = await req("PATCH", "/api/cart/items/abc", {
      token: customerToken,
      body: { quantity: 2 },
    });
    check("invalid listing id → 400", r.status === 400 && r.body.error === "Invalid listing id");

    r = await req("PATCH", `/api/cart/items/${cartListingA.id}`, {
      token: customerToken,
      body: {},
    });
    check("missing quantity → 400", r.status === 400);

    r = await req("PATCH", `/api/cart/items/${cartListingA.id}`, {
      token: customerToken,
      body: { quantity: 0 },
    });
    check("quantity 0 → 400", r.status === 400);

    // A well-formed listing id that isn't in the cart → 404 (can't set what isn't there).
    r = await req("PATCH", `/api/cart/items/${FAKE_ID}`, {
      token: customerToken,
      body: { quantity: 2 },
    });
    check("listing not in cart → 404", r.status === 404);

    // SET Cart Milk from 5 to 2 (proves PATCH sets, it doesn't add).
    r = await req("PATCH", `/api/cart/items/${cartListingA.id}`, {
      token: customerToken,
      body: { quantity: 2 },
    });
    check("set quantity → 200", r.status === 200);
    check("Cart Milk quantity is now exactly 2 (set, not added)", findItem(r.body, "Cart Milk")?.quantity === 2);
    check("Cart Bread untouched (still 1)", findItem(r.body, "Cart Bread")?.quantity === 1);

    // ============ Cart isolation: one customer can't touch another's ============
    console.log("\nCart isolation (per-customer)");
    // customer2 has no cart yet; they add Cart Bread x7 to THEIR OWN cart.
    r = await req("POST", "/api/cart/items", {
      token: customer2Token,
      body: { listing: cartListingB.id, quantity: 7 },
    });
    check("customer2 builds their own cart → 201", r.status === 201);
    check("customer2 cart has just their 1 item (qty 7)", r.body?.cart?.items?.length === 1 && findItem(r.body, "Cart Bread")?.quantity === 7);

    // customer1's cart is completely unaffected by customer2's activity.
    r = await req("GET", "/api/cart", { token: customerToken });
    check("customer1 still sees their OWN 2 items", r.body?.cart?.items?.length === 2);
    check("customer1's Cart Bread is still 1 (not customer2's 7)", findItem(r.body, "Cart Bread")?.quantity === 1);

    // ============ Cart: DELETE /api/cart/items/:listingId ============
    console.log("\nDELETE /api/cart/items/:listingId");

    r = await req("DELETE", `/api/cart/items/${cartListingA.id}`);
    check("no token → 401", r.status === 401);

    r = await req("DELETE", "/api/cart/items/abc", { token: customerToken });
    check("invalid listing id → 400", r.status === 400 && r.body.error === "Invalid listing id");

    // Remove Cart Milk → only Cart Bread remains.
    r = await req("DELETE", `/api/cart/items/${cartListingA.id}`, { token: customerToken });
    check("remove one item → 200", r.status === 200);
    check("Cart Milk gone, Cart Bread remains (1 item)", r.body?.cart?.items?.length === 1 && !!findItem(r.body, "Cart Bread"));

    // Remove the same item again → idempotent, still 200, unchanged.
    r = await req("DELETE", `/api/cart/items/${cartListingA.id}`, { token: customerToken });
    check("removing an item that's already gone → 200 (idempotent)", r.status === 200 && r.body?.cart?.items?.length === 1);

    // ================= Cart: DELETE /api/cart =================
    console.log("\nDELETE /api/cart (clear)");

    r = await req("DELETE", "/api/cart");
    check("no token → 401", r.status === 401);

    r = await req("DELETE", "/api/cart", { token: customerToken });
    check("clear cart → 200 with empty items", r.status === 200 && Array.isArray(r.body?.cart?.items) && r.body.cart.items.length === 0);

    r = await req("GET", "/api/cart", { token: customerToken });
    check("GET after clear → still empty", r.body?.cart?.items?.length === 0);

    // Clearing customer1's cart left customer2's cart untouched.
    r = await req("GET", "/api/cart", { token: customer2Token });
    check("customer2's cart is unaffected by customer1 clearing", r.body?.cart?.items?.length === 1 && findItem(r.body, "Cart Bread")?.quantity === 7);

    // ============ Cart: a line whose listing was deleted ============
    console.log("\nCart: a line whose listing was deleted");
    // A seller may delete a listing that is already in someone's cart. That line
    // then points at nothing. It used to come back as `listing: null`, WITHOUT its
    // id, so the app had no way to remove just that line. Now every cart reply
    // drops such lines, and removes them from the database for good.
    const goneCustomer = await User.create({
      name: "Gone Line Customer",
      email: "goneline@test.com",
      passwordHash: "x",
      role: "customer",
    });
    const goneToken = tokenFor(goneCustomer);
    const goneProduct = await Product.create({
      name: "Cart Gone Item",
      nameAr: "منتج محذوف",
      category: category._id,
    });
    const goneListing = await Listing.create({ shop: shopA._id, product: goneProduct._id, price: 3 });
    await Cart.create({
      customer: goneCustomer._id,
      items: [
        { listing: goneListing._id, quantity: 1 },
        { listing: cartListingA._id, quantity: 2 },
      ],
    });
    await Listing.deleteOne({ _id: goneListing._id });

    r = await req("GET", "/api/cart", { token: goneToken });
    check("GET → 200", r.status === 200);
    check("no line with listing: null in the reply", r.body?.cart?.items?.every((i) => i.listing !== null));
    check("the live line is still there, untouched (Cart Milk x2)", r.body?.cart?.items?.length === 1 && findItem(r.body, "Cart Milk")?.quantity === 2);
    let goneCart = await Cart.findOne({ customer: goneCustomer._id });
    check("the dead line is removed from the database too", goneCart?.items?.length === 1 && goneCart.items[0].listing.toString() === cartListingA.id);

    // The write endpoints reply with the same clean cart.
    const goneListing2 = await Listing.create({ shop: shopA._id, product: goneProduct._id, price: 3 });
    await Cart.updateOne({ customer: goneCustomer._id }, { $push: { items: { listing: goneListing2._id, quantity: 1 } } });
    await Listing.deleteOne({ _id: goneListing2._id });
    r = await req("POST", "/api/cart/items", { token: goneToken, body: { listing: cartListingB.id } });
    check("POST → 201 with no null line (Cart Milk + Cart Bread)", r.status === 201 && r.body?.cart?.items?.length === 2 && r.body.cart.items.every((i) => i.listing !== null));
    goneCart = await Cart.findOne({ customer: goneCustomer._id });
    check("...and the database holds just those 2 lines", goneCart?.items?.length === 2);

    // ========= Home (Step 10, Slice 1): featured + new arrivals =========
    console.log("\nGET /api/products/featured + /new, PATCH /:id/feature");

    // --- FALLBACK: nothing is featured yet ---
    // No product has been flagged at this point, so /featured must NOT be empty —
    // it falls back to the newest products so the homepage strip is never blank.
    let rAll = await req("GET", "/api/products?limit=1");
    const totalProducts = rAll.body?.total; // how many products exist right now
    r = await req("GET", "/api/products/featured");
    const fallbackFeatured = r.body?.products || [];
    check("featured (none flagged) → non-empty fallback to newest", fallbackFeatured.length > 0);
    check("featured fallback size = min(10, total)", fallbackFeatured.length === Math.min(10, totalProducts));
    const fbTimes = fallbackFeatured.map((p) => new Date(p.createdAt).getTime());
    check("featured fallback is newest-first", fbTimes.every((t, i) => i === 0 || fbTimes[i - 1] >= t));
    check(
      "featured populates category name/nameAr only (no slug)",
      !!fallbackFeatured[0]?.category?.name && fallbackFeatured[0]?.category?.slug === undefined
    );

    // Two products to feature. We set createdAt explicitly (save with
    // timestamps:false so Mongoose doesn't overwrite it) so featNew is provably
    // newer than featOld — that makes the newest-first assertions deterministic
    // instead of depending on same-millisecond insertion order. featNew's time is
    // "now", so it's also the newest product in the whole catalog.
    const nowMs = Date.now();
    const featOld = await new Product({
      name: "Featured Old", nameAr: "مميز قديم", category: category._id,
      createdAt: new Date(nowMs - 60000), updatedAt: new Date(nowMs - 60000),
    }).save({ timestamps: false });
    const featNew = await new Product({
      name: "Featured New", nameAr: "مميز جديد", category: category._id,
      createdAt: new Date(nowMs), updatedAt: new Date(nowMs),
    }).save({ timestamps: false });

    // --- ROLE GATE on the admin-only feature route ---
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { body: { isFeatured: true } });
    check("feature: no token → 401", r.status === 401);
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: sellerToken, body: { isFeatured: true } });
    check("feature: seller → 403 (editorial, admin only)", r.status === 403);
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: customerToken, body: { isFeatured: true } });
    check("feature: customer → 403", r.status === 403);

    // --- validation + not-found on the feature route ---
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: adminToken, body: { isFeatured: "yes" } });
    check("feature: non-boolean body → 400", r.status === 400);
    r = await req("PATCH", `/api/products/${FAKE_ID}/feature`, { token: adminToken, body: { isFeatured: true } });
    check("feature: missing product → 404", r.status === 404);
    r = await req("PATCH", "/api/products/abc/feature", { token: adminToken, body: { isFeatured: true } });
    check("feature: invalid id → 400", r.status === 400 && r.body.error === "Invalid product id");

    // --- admin flags both (and proves the SET is idempotent) ---
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: adminToken, body: { isFeatured: true } });
    check("feature: admin sets true → 200 + isFeatured true", r.status === 200 && r.body?.product?.isFeatured === true);
    check("feature: response populates category", r.body?.product?.category?.name === "Grocery");
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: adminToken, body: { isFeatured: true } });
    check("feature: setting true again is idempotent (still true)", r.body?.product?.isFeatured === true);
    await req("PATCH", `/api/products/${featNew.id}/feature`, { token: adminToken, body: { isFeatured: true } });

    // --- FILTERED: /featured now returns ONLY the flagged products, newest first ---
    r = await req("GET", "/api/products/featured");
    const featured = r.body?.products || [];
    const featuredIds = featured.map((p) => p._id);
    check("featured now returns exactly the 2 flagged products", featured.length === 2);
    check("featured are newest-first (featNew before featOld)", featuredIds[0] === featNew.id && featuredIds[1] === featOld.id);
    check("featured excludes un-flagged products", !featuredIds.includes(productId));

    // --- un-feature works too (set false removes it) ---
    r = await req("PATCH", `/api/products/${featOld.id}/feature`, { token: adminToken, body: { isFeatured: false } });
    check("feature: admin sets false → 200 + isFeatured false", r.status === 200 && r.body?.product?.isFeatured === false);
    r = await req("GET", "/api/products/featured");
    check("un-featured product drops out of /featured", !(r.body?.products || []).map((p) => p._id).includes(featOld.id));

    // --- NEW ARRIVALS: newest-first + respects limit + paginated shape ---
    r = await req("GET", "/api/products/new?limit=3");
    const newArr = r.body?.products || [];
    check("new: respects limit (3)", newArr.length === 3);
    check("new: paginated shape (page/limit/total)", r.body?.page === 1 && r.body?.limit === 3 && r.body?.total === totalProducts + 2);
    const naTimes = newArr.map((p) => new Date(p.createdAt).getTime());
    check("new: sorted newest-first by createdAt", naTimes.every((t, i) => i === 0 || naTimes[i - 1] >= t));
    check("new: most recently created product (featNew) is first", newArr[0]?._id === featNew.id);
    check("new: category populated name/nameAr only", !!newArr[0]?.category?.name && newArr[0]?.category?.slug === undefined);

    // ============ Home (Step 10, Slice 2): top stores ============
    console.log("\nGET /api/shops/top");

    // Set each shop's denormalized rating DIRECTLY (updateOne bypasses the review
    // recalc), so ordering is fully under our control regardless of what earlier
    // review tests left behind. The interesting cases:
    //   shopA  5.0 / 20  ┐ tie on ratingAvg — shopA wins on MORE reviews
    //   shopB  5.0 /  1  ┘
    //   otherShop 4.0 / 50  → lower avg, ranks last despite the most reviews
    //   inactiveShop 5.0 / 999 → highest everything, but MUST be excluded (hidden)
    await Shop.updateOne({ _id: shopA._id }, { ratingAvg: 5.0, ratingCount: 20 });
    await Shop.updateOne({ _id: shopB._id }, { ratingAvg: 5.0, ratingCount: 1 });
    await Shop.updateOne({ _id: otherShop._id }, { ratingAvg: 4.0, ratingCount: 50 });
    await Shop.updateOne({ _id: inactiveShop._id }, { ratingAvg: 5.0, ratingCount: 999 });

    r = await req("GET", "/api/shops/top?limit=50");
    const top = r.body?.shops || [];
    const topIds = top.map((s) => String(s._id));
    check("top: 200 with a shops array", r.status === 200 && Array.isArray(top));
    check("top: only the 3 ACTIVE shops (inactive excluded)", top.length === 3);
    check("top: inactive shop excluded even with the highest rating", !topIds.includes(String(inactiveShop._id)));
    check("top: highest ratingAvg first, tiebreaker by ratingCount (A, B, other)",
      topIds[0] === String(shopA._id) && topIds[1] === String(shopB._id) && topIds[2] === String(otherShop._id));

    // Safe public projection: no owner (and therefore no owner email) leaks.
    const card = top[0];
    check("top: safe fields present (name, phone, ratingAvg, ratingCount)",
      card.name !== undefined && card.phone !== undefined && card.ratingAvg !== undefined && card.ratingCount !== undefined);
    check("top: owner NOT leaked", card.owner === undefined);

    r = await req("GET", "/api/shops/top?limit=2");
    check("top: respects limit (2 → shopA, shopB)", (r.body?.shops || []).length === 2);

    // ========= Home (Step 10, Slice 3): bundled GET /api/home =========
    console.log("\nGET /api/home");

    r = await req("GET", "/api/home");
    const home = r.body || {};
    check("home: 200", r.status === 200);
    check("home: has featured/newArrivals/topStores arrays",
      Array.isArray(home.featured) && Array.isArray(home.newArrivals) && Array.isArray(home.topStores));
    check("home: all three lists non-empty (data exists)",
      home.featured.length > 0 && home.newArrivals.length > 0 && home.topStores.length > 0);

    // The bundle must MATCH the standalone endpoints (they share the same helpers,
    // so their first item — the top of each deterministic sort — must be identical).
    const rHomeNew = await req("GET", "/api/products/new?limit=8");
    check("home.newArrivals matches /api/products/new (same first product)",
      home.newArrivals[0]?._id === rHomeNew.body?.products?.[0]?._id);
    const rHomeTop = await req("GET", "/api/shops/top?limit=8");
    check("home.topStores matches /api/shops/top (same first shop)",
      String(home.topStores[0]?._id) === String(rHomeTop.body?.shops?.[0]?._id));
    const rHomeFeat = await req("GET", "/api/products/featured?limit=8");
    check("home.featured matches /api/products/featured (same first product)",
      home.featured[0]?._id === rHomeFeat.body?.products?.[0]?._id);

    // topStores goes through the same safe projection here too — no owner leak.
    check("home: topStores owner NOT leaked", home.topStores[0]?.owner === undefined);

    // ============ Global Search (Slice 1): GET /api/search — products ============
    console.log("\nGET /api/search (Slice 1: products)");

    // Seed 6 products sharing a distinctive token so we can prove the dropdown
    // CAPS each group at 5 while `counts` still reports the TRUE total (6). The
    // token is deliberately weird so nothing else in the catalog matches it.
    for (let i = 1; i <= 6; i++) {
      await Product.create({
        name: `Zzsearch Item ${i}`,
        nameAr: `منتج بحث ${i}`,
        category: category._id,
      });
    }
    // A product whose distinctive term lives ONLY in nameAr (its English name has
    // no such token) — proves Arabic matching works, not just English.
    await Product.create({
      name: "Arabic Only Match",
      nameAr: "بحثفريد",
      category: category._id,
    });

    r = await req("GET", "/api/search?q=Zzsearch");
    check(
      "bundle shape: query + products[] + counts{}",
      r.status === 200 &&
        typeof r.body?.query === "string" &&
        Array.isArray(r.body?.products) &&
        typeof r.body?.counts === "object"
    );
    check("products capped at DROPDOWN_LIMIT (5 of 6)", r.body?.products?.length === 5);
    check("counts.products reports the TRUE total (6)", r.body?.counts?.products === 6);
    check(
      "every returned product actually matches the query",
      r.body.products.every((p) => /zzsearch/i.test(p.name) || /zzsearch/i.test(p.nameAr))
    );
    check(
      "results carry category populated (name/nameAr only, no slug)",
      !!r.body.products[0]?.category?.name && r.body.products[0]?.category?.slug === undefined
    );

    // Case-insensitive PARTIAL match on the English name (finds "Sugar").
    r = await req("GET", "/api/search?q=sug");
    check(
      "q=sug finds Sugar by name (partial, case-insensitive)",
      r.status === 200 && r.body.products.some((p) => p.name === "Sugar")
    );

    // Match on the ARABIC name only — the term isn't in the English name.
    r = await req("GET", "/api/search?q=" + encodeURIComponent("بحثفريد"));
    check(
      "q=بحثفريد finds the product via nameAr",
      r.status === 200 && r.body.products.some((p) => p.name === "Arabic Only Match")
    );
    check("counts.products for the nameAr-only match is 1", r.body?.counts?.products === 1);

    // Empty query → nothing to search: empty group + zero count, still 200 (not 400).
    r = await req("GET", "/api/search?q=");
    check(
      "empty q → 200 with empty products and count 0",
      r.status === 200 &&
        Array.isArray(r.body?.products) &&
        r.body.products.length === 0 &&
        r.body?.counts?.products === 0
    );

    // A regex metacharacter must be treated literally, never crash the server.
    r = await req("GET", "/api/search?q=" + encodeURIComponent("("));
    check("q='(' does not crash (regex escaped) → 200", r.status === 200);

    // ============ Global Search (Slice 2): shops in the bundle ============
    console.log("\nGET /api/search (Slice 2: shops)");

    // Four shops that all match the token "Zqshop" — but via DIFFERENT fields, to
    // prove a shop is found by name OR area OR description. The 4th is INACTIVE and
    // must be excluded even though its name matches. (Description is matched by the
    // filter but isn't in the public projection, so it won't be echoed back.)
    await Shop.create({ owner: seller._id, name: "Zqshop Market", phone: "9" });
    await Shop.create({ owner: seller._id, name: "Plain Store", phone: "9", area: "Zqshop District" });
    await Shop.create({ owner: seller._id, name: "Another Store", phone: "9", description: "the best Zqshop deals in town" });
    await Shop.create({ owner: seller._id, name: "Zqshop Hidden", phone: "9", isActive: false });

    r = await req("GET", "/api/search?q=Zqshop");
    check("bundle now includes a shops[] array", r.status === 200 && Array.isArray(r.body?.shops));
    const shopNames = (r.body?.shops || []).map((s) => s.name);
    check("shop matched by NAME is found (Zqshop Market)", shopNames.includes("Zqshop Market"));
    check("shop matched by AREA is found (Plain Store)", shopNames.includes("Plain Store"));
    check("shop matched by DESCRIPTION is found (Another Store)", shopNames.includes("Another Store"));
    check("counts.shops = 3 active matches (inactive excluded)", r.body?.counts?.shops === 3);
    check("inactive shop excluded despite matching name", !shopNames.includes("Zqshop Hidden"));
    check("shop carries safe public fields (name, phone, area)",
      r.body.shops[0]?.name !== undefined && r.body.shops[0]?.phone !== undefined);
    check("shop owner NOT leaked", r.body.shops.every((s) => s.owner === undefined));
    check("shop isActive NOT leaked (internal flag)", r.body.shops.every((s) => s.isActive === undefined));

    // ============ Global Search (Slice 3): categories in the bundle ============
    console.log("\nGET /api/search (Slice 3: categories)");

    // A category matched by NAME ("Zqcat"), one matched only by its Arabic nameAr,
    // and an INACTIVE one that must be excluded even though its name matches.
    // (Slugs are unique, so each gets its own.)
    await Category.create({ name: "Zqcat Supplies", nameAr: "لوازم", slug: "zqcat-supplies" });
    await Category.create({ name: "Plain Category", nameAr: "زقكاتفريد", slug: "plain-cat-zq" });
    await Category.create({ name: "Zqcat Hidden", nameAr: "مخفي", slug: "zqcat-hidden", isActive: false });

    r = await req("GET", "/api/search?q=Zqcat");
    check("bundle now includes a categories[] array", r.status === 200 && Array.isArray(r.body?.categories));
    const catNames = (r.body?.categories || []).map((c) => c.name);
    check("category matched by NAME is found (Zqcat Supplies)", catNames.includes("Zqcat Supplies"));
    check("counts.categories = 1 active name match", r.body?.counts?.categories === 1);
    check("inactive category excluded despite matching name", !catNames.includes("Zqcat Hidden"));

    // Match on the ARABIC name only — the token isn't in the English name.
    r = await req("GET", "/api/search?q=" + encodeURIComponent("زقكاتفريد"));
    check(
      "q=زقكاتفريد finds the category via nameAr",
      (r.body?.categories || []).some((c) => c.name === "Plain Category")
    );
    check("counts.categories for the nameAr-only match is 1", r.body?.counts?.categories === 1);

    // Full bundle sanity: a query that hits ALL THREE types at once returns all
    // three populated. "Zq" is the shared prefix of our shop + category test tokens
    // (Zqshop / Zqcat); "Zzsearch" products don't match "Zq", so we add a product
    // that does, to prove one query can light up every group.
    await Product.create({ name: "Zqproduct Sample", nameAr: "عينة", category: category._id });
    r = await req("GET", "/api/search?q=Zq");
    check(
      "one query fills products + shops + categories together",
      r.body?.products?.length > 0 && r.body?.shops?.length > 0 && r.body?.categories?.length > 0
    );
    check(
      "counts present for all three groups",
      typeof r.body?.counts?.products === "number" &&
        typeof r.body?.counts?.shops === "number" &&
        typeof r.body?.counts?.categories === "number"
    );

    // ============ Global Search (Slice 4): ?type= "see all" paginated ============
    console.log("\nGET /api/search?type=… (Slice 4: see-all pagination)");

    // We seeded 6 "Zzsearch" products back in Slice 1 — perfect for paging.
    r = await req("GET", "/api/search?q=Zzsearch&type=products&limit=2");
    check(
      "type=products → { query, type, results, page, limit, total }",
      r.status === 200 &&
        r.body?.type === "products" &&
        Array.isArray(r.body?.results) &&
        r.body?.page === 1 &&
        r.body?.limit === 2 &&
        typeof r.body?.total === "number"
    );
    check("see-all page 1 (limit 2) → 2 results", r.body?.results?.length === 2);
    check("total counts ALL matches, not just the page (6)", r.body?.total === 6);

    r = await req("GET", "/api/search?q=Zzsearch&type=products&page=3&limit=2");
    check("see-all page 3 of limit 2 → the final 2 of 6", r.body?.results?.length === 2 && r.body?.page === 3);

    // The "see all" page is NOT capped at the dropdown's 5 — it pages the full set.
    r = await req("GET", "/api/search?q=Zzsearch&type=products&limit=50");
    check("see-all returns beyond the dropdown cap of 5 (all 6)", r.body?.results?.length === 6);

    // Shops/categories see-all obey the same safe rules as the bundle.
    r = await req("GET", "/api/search?q=Zqshop&type=shops&limit=50");
    check(
      "type=shops → only active matches (3), owner never leaked",
      r.body?.total === 3 && r.body.results.every((s) => s.owner === undefined)
    );

    r = await req("GET", "/api/search?q=Zqcat&type=categories");
    check("type=categories → the 1 active name match", r.body?.type === "categories" && r.body?.total === 1);

    // Unknown type → 400 (a caller mistake, not a silent fallback to the bundle).
    r = await req("GET", "/api/search?q=x&type=bogus");
    check("unknown type → 400 Invalid search type", r.status === 400 && r.body?.error === "Invalid search type");

    // Empty q in see-all mode → empty results + total 0, still 200.
    r = await req("GET", "/api/search?type=products&q=");
    check(
      "empty q in see-all → 200, empty results, total 0",
      r.status === 200 &&
        Array.isArray(r.body?.results) &&
        r.body.results.length === 0 &&
        r.body?.total === 0
    );

    // ======================= Order fixtures =========================
    // A fresh customer with their own cart, plus listings in TWO different
    // shops, so checkout has to split one cart into two orders.
    const orderCustomer = await User.create({
      name: "Order Customer",
      email: "ordercustomer@test.com",
      passwordHash: "x",
      phone: "0591111111",
      role: "customer",
    });
    const orderCustomerToken = tokenFor(orderCustomer);

    const orderProductA = await Product.create({
      name: "Order Milk",
      nameAr: "حليب الطلب",
      category: category._id,
      unit: "L",
    });
    const orderProductB = await Product.create({
      name: "Order Bread",
      nameAr: "خبز الطلب",
      category: category._id,
      unit: "piece",
    });
    // shopA (owned by `seller`) and otherShop (owned by `otherSeller`).
    const orderListingA = await Listing.create({
      shop: shopA._id,
      product: orderProductA._id,
      price: 10,
    });
    const orderListingB = await Listing.create({
      shop: otherShop._id,
      product: orderProductB._id,
      price: 4,
    });

    // Small helpers for this section.
    const addToCart = (token, listingId, quantity) =>
      req("POST", "/api/cart/items", { token, body: { listing: listingId, quantity } });
    const findOrderForShop = (body, shopName) =>
      body?.orders?.find((o) => o.shop?.name === shopName);

    // ================= Orders: POST /api/orders =================
    console.log("\nPOST /api/orders");

    r = await req("POST", "/api/orders", { body: { contactPhone: "0599" } });
    check("no token → 401", r.status === 401);

    r = await req("POST", "/api/orders", {
      token: sellerToken,
      body: { contactPhone: "0599" },
    });
    check("non-customer (seller) → 403", r.status === 403);

    // This customer has never touched their cart → nothing to order.
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    check("no cart at all → 400 Cart is empty", r.status === 400 && r.body?.error === "Cart is empty");
    check("...code cart_empty", r.body?.code === "cart_empty");

    // Build a cart that MIXES two shops: 3 × Milk (₪10) from Shop A,
    // 2 × Bread (₪4) from Other Shop.
    await addToCart(orderCustomerToken, orderListingA.id, 3);
    await addToCart(orderCustomerToken, orderListingB.id, 2);

    // (zod reports its own "expected string, received undefined" for a MISSING
    // field — our custom message covers the empty-string case. Same as the
    // cart's "missing listing → 400" check above: we assert the status.)
    r = await req("POST", "/api/orders", { token: orderCustomerToken, body: {} });
    check("missing contactPhone → 400", r.status === 400);

    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "" },
    });
    check("empty contactPhone → 400 Contact phone is required", r.status === 400 && r.body?.error === "Contact phone is required");

    // --- the happy path: one cart becomes TWO orders ---
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599123456", note: "call before 6pm" },
    });
    check("checkout → 201", r.status === 201);
    check("one cart with 2 shops → 2 orders", r.body?.orders?.length === 2);

    const shopAOrder = findOrderForShop(r.body, "Shop A");
    const otherShopOrder = findOrderForShop(r.body, "Other Shop");
    const shopAOrderId = shopAOrder?._id;

    check("an order per shop, each with ONE shop", !!shopAOrder && !!otherShopOrder);
    check("Shop A order has only its own line", shopAOrder?.items?.length === 1 && shopAOrder.items[0].productName === "Order Milk");
    check("Other Shop order has only its own line", otherShopOrder?.items?.length === 1 && otherShopOrder.items[0].productName === "Order Bread");
    check("subtotal = 3 × ₪10 = 30", shopAOrder?.subtotal === 30);
    check("total equals subtotal (no fees in Step 12)", shopAOrder?.total === 30);
    check("second shop's subtotal = 2 × ₪4 = 8", otherShopOrder?.subtotal === 8);
    check("status starts at pending", shopAOrder?.status === "pending");
    check("contactPhone + note stored", shopAOrder?.contactPhone === "0599123456" && shopAOrder?.note === "call before 6pm");

    // The line is a frozen photograph: price + display fields copied onto it.
    const shopALine = shopAOrder?.items?.[0];
    check("line froze priceAtOrder (10)", shopALine?.priceAtOrder === 10);
    check("line froze the product names + unit", shopALine?.productNameAr === "حليب الطلب" && shopALine?.unit === "L");
    check("line keeps listing + product ids for traceability", !!shopALine?.listing && !!shopALine?.product);

    // Safe population: the seller gets the customer's name + phone (that's the
    // whole point of the app), but never their email or password hash.
    check("customer populated with name + phone", shopAOrder?.customer?.name === "Order Customer" && shopAOrder?.customer?.phone !== undefined);
    check("no email leaked on the customer", shopAOrder?.customer?.email === undefined);
    check("no owner leaked on the shop", shopAOrder?.shop?.owner === undefined);

    // The cart has done its job and is now empty...
    r = await req("GET", "/api/cart", { token: orderCustomerToken });
    check("cart is emptied by checkout", r.body?.cart?.items?.length === 0);

    // ...which makes the cart its own idempotency token: a double-submit can't
    // silently create a second identical set of orders.
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599123456" },
    });
    check("double-submit → 400 Cart is empty (no duplicate orders)", r.status === 400 && r.body?.error === "Cart is empty");
    check("...code cart_empty (the app can send the customer to My orders)", r.body?.code === "cart_empty");

    // --- refusals: things that must block a checkout ---
    // Out of stock. Note this listing goes in shopB, not shopA: orderProductA
    // already has a shopA listing, and the unique (shop, product) index would
    // reject a second one.
    const oosListing = await Listing.create({
      shop: shopB._id,
      product: orderProductA._id,
      price: 7,
      inStock: false,
    });
    await addToCart(orderCustomerToken, oosListing.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    check("out-of-stock item → 409", r.status === 409 && r.body?.error === "Order Milk is out of stock");
    check("...code out_of_stock", r.body?.code === "out_of_stock");
    await req("DELETE", "/api/cart", { token: orderCustomerToken });

    // A shop that has been hidden can't take orders.
    const hiddenListing = await Listing.create({
      shop: inactiveShop._id,
      product: orderProductB._id,
      price: 5,
    });
    await addToCart(orderCustomerToken, hiddenListing.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    check("inactive shop → 409", r.status === 409 && r.body?.error === "Hidden Shop is not accepting orders right now");
    check("...code shop_closed", r.body?.code === "shop_closed");
    await req("DELETE", "/api/cart", { token: orderCustomerToken });

    // A listing deleted AFTER it went into the cart leaves a dangling line. We
    // must refuse clearly, not crash and not silently drop it.
    const doomedListing = await Listing.create({
      shop: shopB._id,
      product: orderProductB._id,
      price: 6,
    });
    await addToCart(orderCustomerToken, doomedListing.id, 1);
    await Listing.deleteOne({ _id: doomedListing._id });
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    check("deleted listing in cart → 409 (not a 500)", r.status === 409 && /no longer available/.test(r.body?.error || ""));
    check("...code item_unavailable", r.body?.code === "item_unavailable");
    // What the app does next: reload the cart. The dead line is gone by itself.
    r = await req("GET", "/api/cart", { token: orderCustomerToken });
    check("...reloading the cart drops the dead line by itself", r.status === 200 && r.body?.cart?.items?.length === 0);
    await req("DELETE", "/api/cart", { token: orderCustomerToken });

    // --- THE SECURITY TEST ---
    // A client must never be able to set its own price, total, status or owner.
    // All of those keys are simply absent from the zod whitelist, so they're
    // stripped. This check is silent when it works and catastrophic if it ever
    // stops working.
    await addToCart(orderCustomerToken, orderListingA.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: {
        contactPhone: "0500000000",
        subtotal: 1,
        total: 1,
        status: "completed",
        customer: customer.id,
        shop: otherShop.id,
        items: [{ productName: "Free stuff", priceAtOrder: 0, quantity: 99 }],
      },
    });
    const hacked = r.body?.orders?.[0];
    check("injected total/subtotal ignored → server computed ₪10", r.status === 201 && hacked?.total === 10 && hacked?.subtotal === 10);
    check("injected status ignored → pending", hacked?.status === "pending");
    check("injected items ignored → the real cart line", hacked?.items?.length === 1 && hacked.items[0].productName === "Order Milk");
    check("injected customer ignored → the token's user", hacked?.customer?.name === "Order Customer");
    const secondCheckoutOrderId = hacked?._id;

    // ================= Orders: GET /api/orders =================
    console.log("\nGET /api/orders");

    r = await req("GET", "/api/orders");
    check("no token → 401", r.status === 401);

    r = await req("GET", "/api/orders", { token: sellerToken });
    check("non-customer (seller) → 403", r.status === 403);

    r = await req("GET", "/api/orders", { token: orderCustomerToken });
    check("my orders → 200", r.status === 200);
    check("paginated shape { orders, page, limit, total }", Array.isArray(r.body?.orders) && r.body?.page === 1 && r.body?.limit === 20 && r.body?.total === 3);
    check("newest checkout first", r.body?.orders?.[0]?._id === secondCheckoutOrderId);
    check("every order belongs to me", r.body?.orders?.every((o) => o.customer?.name === "Order Customer"));

    // A customer with no orders sees an empty page, not an error.
    r = await req("GET", "/api/orders", { token: customer2Token });
    check("customer with no orders → empty page, 200", r.status === 200 && r.body?.total === 0);

    r = await req("GET", "/api/orders?status=banana", { token: orderCustomerToken });
    check("unknown ?status → 400 Invalid status", r.status === 400 && r.body?.error === "Invalid status");

    r = await req("GET", "/api/orders?status=pending", { token: orderCustomerToken });
    check("?status=pending → all 3", r.body?.total === 3);

    r = await req("GET", "/api/orders?status=completed", { token: orderCustomerToken });
    check("?status=completed → none yet", r.body?.total === 0);

    r = await req("GET", "/api/orders?limit=2", { token: orderCustomerToken });
    check("?limit=2 → 2 of 3", r.body?.orders?.length === 2 && r.body?.total === 3);

    // ================= Orders: GET /api/orders/:id =================
    console.log("\nGET /api/orders/:id");

    r = await req("GET", `/api/orders/${shopAOrderId}`);
    check("no token → 401", r.status === 401);

    r = await req("GET", "/api/orders/abc", { token: orderCustomerToken });
    check("invalid order id → 400", r.status === 400 && r.body?.error === "Invalid order id");

    r = await req("GET", `/api/orders/${FAKE_ID}`, { token: orderCustomerToken });
    check("unknown order id → 404", r.status === 404 && r.body?.error === "Order not found");

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: orderCustomerToken });
    check("the customer who placed it → 200", r.status === 200 && r.body?.order?._id === shopAOrderId);

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: sellerToken });
    check("the seller who owns the shop → 200", r.status === 200);

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: adminToken });
    check("an admin → 200", r.status === 200);

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: customer2Token });
    check("a different customer → 403", r.status === 403 && r.body?.error === "Forbidden");

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: tokenFor(otherSeller) });
    check("a seller who doesn't own the shop → 403", r.status === 403);

    // ============ THE POINT OF THE WHOLE FEATURE: frozen prices ============
    // The shop raises its price after the order was placed. The order must NOT
    // change — it records what was agreed, not what things cost today.
    await Listing.findByIdAndUpdate(orderListingA._id, { price: 99 });

    r = await req("GET", `/api/products/${orderProductA.id}/listings`);
    const liveShopA = r.body?.listings?.find((l) => l.shop?.name === "Shop A");
    check("the LIVE listing price really did change to 99", liveShopA?.price === 99);

    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: orderCustomerToken });
    check("the order STILL shows priceAtOrder 10", r.body?.order?.items?.[0]?.priceAtOrder === 10);
    check("the order's subtotal is unchanged (30)", r.body?.order?.subtotal === 30);

    // ============ Orders: GET /api/orders/incoming (seller inbox) ============
    console.log("\nGET /api/orders/incoming");
    // State of play: orderCustomer has 3 orders — two at shopA (owned by
    // `seller`) and one at otherShop (owned by `otherSeller`). All still pending.
    const otherShopOrderId = otherShopOrder?._id;

    r = await req("GET", "/api/orders/incoming");
    check("no token → 401", r.status === 401);

    r = await req("GET", "/api/orders/incoming", { token: orderCustomerToken });
    check("a customer → 403", r.status === 403);

    // ROUTE ORDER PROOF: if /:id were registered first, Express would read
    // "incoming" as an order id and answer 400 "Invalid order id".
    r = await req("GET", "/api/orders/incoming", { token: sellerToken });
    check("/incoming is NOT swallowed by /:id → 200", r.status === 200);
    check("paginated shape { orders, page, limit, total }", Array.isArray(r.body?.orders) && r.body?.page === 1 && r.body?.total === 2);
    check("seller sees BOTH of their shopA orders", r.body?.orders?.every((o) => o.shop?.name === "Shop A"));
    check("seller never sees another shop's order", !r.body?.orders?.some((o) => o._id === otherShopOrderId));

    // A seller may own several shops, so the inbox spans all of them — and
    // stops exactly at the shops they own.
    r = await req("GET", "/api/orders/incoming", { token: tokenFor(otherSeller) });
    check("the OTHER seller sees only their own 1 order", r.body?.total === 1 && r.body?.orders?.[0]?._id === otherShopOrderId);

    r = await req("GET", "/api/orders/incoming", { token: adminToken });
    check("an admin sees every order in the marketplace (3)", r.body?.total === 3);

    // $in: [] matches nothing, so this needs no special case in the controller.
    const shoplessSeller = await User.create({
      name: "Shopless Seller",
      email: "shopless@test.com",
      passwordHash: "x",
      role: "seller",
    });
    r = await req("GET", "/api/orders/incoming", { token: tokenFor(shoplessSeller) });
    check("a seller with no shops → empty page, 200 (not an error)", r.status === 200 && r.body?.total === 0);

    r = await req("GET", "/api/orders/incoming?status=banana", { token: sellerToken });
    check("unknown ?status → 400 Invalid status", r.status === 400 && r.body?.error === "Invalid status");

    // ?shop=<id>: one shop's inbox (slice 17.1). `seller` owns Shop A (2 orders)
    // and Shop B (none); otherShop (1 order) belongs to otherSeller.
    console.log("\nGET /api/orders/incoming?shop= (one shop's inbox)");

    r = await req("GET", `/api/orders/incoming?shop=${shopA._id}`, { token: sellerToken });
    check("my Shop A → its 2 orders", r.status === 200 && r.body?.total === 2 && r.body.orders.every((o) => o.shop?.name === "Shop A"));

    r = await req("GET", `/api/orders/incoming?shop=${shopB._id}`, { token: sellerToken });
    check("my Shop B (no orders yet) → empty page, 200", r.status === 200 && r.body?.total === 0);

    r = await req("GET", `/api/orders/incoming?shop=${otherShop._id}`, { token: sellerToken });
    check("another seller's shop → 403", r.status === 403);

    r = await req("GET", `/api/orders/incoming?shop=${shopA._id}`, { token: tokenFor(otherSeller) });
    check("...and the other way round → 403", r.status === 403);

    r = await req("GET", `/api/orders/incoming?shop=${FAKE_ID}`, { token: sellerToken });
    check("a shop id that doesn't exist → 403 (it isn't one of mine)", r.status === 403);

    r = await req("GET", "/api/orders/incoming?shop=banana", { token: sellerToken });
    check("a malformed shop id → 400 Invalid shop id", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("GET", `/api/orders/incoming?shop=${shopA._id}&shop=${shopB._id}`, { token: sellerToken });
    check("?shop given twice → 400 (not silently one of them)", r.status === 400);

    r = await req("GET", `/api/orders/incoming?shop=${otherShop._id}`, { token: adminToken });
    check("an admin may look at ANY shop's inbox", r.status === 200 && r.body?.total === 1 && r.body.orders[0]._id === otherShopOrderId);

    r = await req("GET", `/api/orders/incoming?shop=${shopA._id}&status=pending`, { token: sellerToken });
    check("?shop and ?status combine", r.status === 200 && r.body?.total === 2);

    r = await req("GET", `/api/orders/incoming?shop=${shopA._id}&status=completed`, { token: sellerToken });
    check("...and narrow each other (no completed orders yet)", r.status === 200 && r.body?.total === 0);

    // ============ Orders: PATCH /api/orders/:id/status ============
    console.log("\nPATCH /api/orders/:id/status");

    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, { body: { status: "accepted" } });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", "/api/orders/abc/status", {
      token: sellerToken,
      body: { status: "accepted" },
    });
    check("invalid order id → 400", r.status === 400 && r.body?.error === "Invalid order id");

    r = await req("PATCH", `/api/orders/${FAKE_ID}/status`, {
      token: sellerToken,
      body: { status: "accepted" },
    });
    check("unknown order → 404", r.status === 404 && r.body?.error === "Order not found");

    // A stranger is refused BEFORE the body is even looked at, so they learn
    // nothing about the order.
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: customer2Token,
      body: { status: "accepted" },
    });
    check("a stranger → 403", r.status === 403 && r.body?.error === "Forbidden");

    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "banana" },
    });
    check("not a real status → 400 Invalid status", r.status === 400 && r.body?.error === "Invalid status");

    // 403 vs 409, the distinction that matters:
    // the move EXISTS but not for a customer → 403.
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: orderCustomerToken,
      body: { status: "accepted" },
    });
    check("customer tries to ACCEPT their own order → 403 (not their move)", r.status === 403);

    // the move doesn't exist from here FOR ANYONE → 409.
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "completed" },
    });
    check("pending → completed skips a step → 409", r.status === 409 && r.body?.error === "Cannot change a pending order to completed");

    // --- the happy path: the seller walks one order all the way through ---
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "accepted" },
    });
    check("seller: pending → accepted → 200", r.status === 200 && r.body?.order?.status === "accepted");

    // Now that it's accepted, the customer has lost the right to cancel — the
    // shop may already have set stock aside.
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: orderCustomerToken,
      body: { status: "cancelled" },
    });
    check("customer can NOT cancel an accepted order → 403", r.status === 403);

    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "ready" },
    });
    check("seller: accepted → ready → 200", r.status === 200 && r.body?.order?.status === "ready");

    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "completed" },
    });
    check("seller: ready → completed → 200", r.status === 200 && r.body?.order?.status === "completed");

    // Terminal means terminal — for everybody.
    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: sellerToken,
      body: { status: "pending" },
    });
    check("completed is terminal → 409", r.status === 409 && r.body?.error === "Cannot change a completed order to pending");

    r = await req("PATCH", `/api/orders/${shopAOrderId}/status`, {
      token: adminToken,
      body: { status: "ready" },
    });
    check("not even an admin can un-complete an order → 409", r.status === 409);

    // --- cancellation ---
    // A customer MAY cancel while it's still just a request.
    r = await req("PATCH", `/api/orders/${otherShopOrderId}/status`, {
      token: orderCustomerToken,
      body: { status: "cancelled", cancelReason: "changed my mind" },
    });
    check("customer cancels their own PENDING order → 200", r.status === 200 && r.body?.order?.status === "cancelled");
    check("cancelReason is stored", r.body?.order?.cancelReason === "changed my mind");

    r = await req("PATCH", `/api/orders/${otherShopOrderId}/status`, {
      token: tokenFor(otherSeller),
      body: { status: "accepted" },
    });
    check("cancelled is terminal too → 409", r.status === 409);

    // A seller may cancel from any non-terminal state.
    r = await req("PATCH", `/api/orders/${secondCheckoutOrderId}/status`, {
      token: sellerToken,
      body: { status: "cancelled", cancelReason: "sold out" },
    });
    check("seller cancels a pending order → 200", r.status === 200 && r.body?.order?.status === "cancelled");

    // cancelReason is ignored when the move isn't a cancellation, so it can't
    // linger misleadingly on a live order. Every order above is terminal by now,
    // so place a fresh one to move.
    await addToCart(orderCustomerToken, orderListingB.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    const freshOrderId = r.body?.orders?.[0]?._id;
    check("placed a fresh pending order to test against", r.status === 201 && !!freshOrderId);

    r = await req("PATCH", `/api/orders/${freshOrderId}/status`, {
      token: adminToken,
      body: { status: "accepted", cancelReason: "should be ignored" },
    });
    check("cancelReason ignored on a non-cancel move", r.status === 200 && r.body?.order?.status === "accepted" && r.body?.order?.cancelReason === undefined);

    // An admin may make any move a seller may — but only those.
    r = await req("PATCH", `/api/orders/${freshOrderId}/status`, {
      token: adminToken,
      body: { status: "ready" },
    });
    check("admin can drive a shop's order forward → 200", r.status === 200 && r.body?.order?.status === "ready");

    // The status filters now have something real to filter.
    r = await req("GET", "/api/orders?status=completed", { token: orderCustomerToken });
    check("my orders ?status=completed → the 1 we completed", r.body?.total === 1);

    r = await req("GET", "/api/orders/incoming?status=cancelled", { token: sellerToken });
    check("inbox ?status=cancelled → the 1 the seller cancelled", r.body?.total === 1);

    // ================= Areas: GET /api/areas =================
    console.log("\nGET /api/areas");

    const rimal = await Area.create({ name: "Rimal", nameAr: "الرمال", slug: "rimal" });
    const nuseirat = await Area.create({ name: "Nuseirat", nameAr: "النصيرات", slug: "nuseirat" });
    const khanYounis = await Area.create({ name: "Khan Younis", nameAr: "خان يونس", slug: "khan-younis" });
    const retiredArea = await Area.create({
      name: "Retired Area",
      nameAr: "منطقة قديمة",
      slug: "retired-area",
      isActive: false,
    });

    r = await req("GET", "/api/areas");
    check("public, no token needed → 200", r.status === 200);
    check("returns the 3 ACTIVE areas, hiding the retired one", r.body?.areas?.length === 3);
    check("sorted by English name (Khan Younis first)", r.body?.areas?.[0]?.name === "Khan Younis");
    check("each area carries its Arabic name + slug", r.body?.areas?.[0]?.nameAr === "خان يونس" && !!r.body.areas[0].slug);

    // The slug's unique index is what makes `npm run seed:areas` idempotent.
    let dupErr = null;
    try {
      await Area.create({ name: "Rimal Again", nameAr: "x", slug: "rimal" });
    } catch (err) {
      dupErr = err;
    }
    check("duplicate slug rejected by the unique index", dupErr?.code === 11000);

    // ========== Delivery zones: PATCH /api/shops/:shopId/delivery-zones ==========
    console.log("\nPATCH /api/shops/:shopId/delivery-zones");

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      body: { zones: [] },
    });
    check("no token → 401", r.status === 401);

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: customerToken,
      body: { zones: [] },
    });
    check("a customer → 403", r.status === 403);

    // A seller may configure only their OWN shop.
    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: tokenFor(otherSeller),
      body: { zones: [] },
    });
    check("a seller who doesn't own the shop → 403", r.status === 403 && r.body?.error === "Forbidden");

    r = await req("PATCH", "/api/shops/abc/delivery-zones", {
      token: sellerToken,
      body: { zones: [] },
    });
    check("invalid shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("PATCH", `/api/shops/${FAKE_ID}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [] },
    });
    check("unknown shop → 404", r.status === 404 && r.body?.error === "Shop not found");

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: {},
    });
    check("missing zones array → 400", r.status === 400);

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [{ area: rimal.id, fee: -1 }] },
    });
    check("negative fee → 400", r.status === 400 && r.body?.error === "Fee cannot be negative");

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [{ area: "abc", fee: 5 }] },
    });
    check("invalid area id → 400 (body id, so 400 not 404)", r.status === 400 && r.body?.error === "Invalid area id");

    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [{ area: FAKE_ID, fee: 5 }] },
    });
    check("area doesn't exist → 400 Area not found", r.status === 400 && r.body?.error === "Area not found");

    // One shop must not list the same area twice with two different fees. This
    // is a per-document rule, so it can't be a unique index.
    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: {
        zones: [
          { area: rimal.id, fee: 5 },
          { area: rimal.id, fee: 9 },
        ],
      },
    });
    check("same area twice → 400 Duplicate delivery zone", r.status === 400 && r.body?.error === "Duplicate delivery zone");

    // --- the happy path ---
    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: {
        zones: [
          { area: rimal.id, fee: 5 },
          { area: nuseirat.id, fee: 10 },
        ],
      },
    });
    check("set 2 zones → 200", r.status === 200 && r.body?.shop?.deliveryZones?.length === 2);
    const rimalZone = r.body?.shop?.deliveryZones?.find((z) => z.area?.slug === "rimal");
    check("the zone's area is populated (name/nameAr/slug)", rimalZone?.area?.name === "Rimal" && rimalZone?.area?.nameAr === "الرمال");
    check("the fee is stored alongside it", rimalZone?.fee === 5);

    // A fee of 0 is a real answer — "I deliver here for free" — not a missing one.
    r = await req("PATCH", `/api/shops/${shopB.id}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [{ area: rimal.id, fee: 0 }] },
    });
    check("fee 0 (free delivery) is allowed", r.status === 200 && r.body?.shop?.deliveryZones?.[0]?.fee === 0);

    // An admin may configure any shop.
    r = await req("PATCH", `/api/shops/${otherShop.id}/delivery-zones`, {
      token: adminToken,
      body: { zones: [{ area: khanYounis.id, fee: 7 }] },
    });
    check("an admin can set any shop's zones → 200", r.status === 200);

    // REPLACES, doesn't merge — this is the surprising bit worth testing.
    r = await req("PATCH", `/api/shops/${shopA.id}/delivery-zones`, {
      token: sellerToken,
      body: { zones: [{ area: khanYounis.id, fee: 3 }] },
    });
    check("PATCH REPLACES the whole list (2 zones → 1)", r.status === 200 && r.body?.shop?.deliveryZones?.length === 1);
    check("the replacement is the new zone, not the old ones", r.body?.shop?.deliveryZones?.[0]?.area?.slug === "khan-younis");

    // ============ GET /api/shops?deliversTo= ============
    console.log("\nGET /api/shops?deliversTo=");
    // State: shopA → Khan Younis ₪3 · shopB → Rimal ₪0 · otherShop → Khan Younis ₪7
    // (inactiveShop has no zones and is hidden from public reads anyway.)

    r = await req("GET", "/api/shops");
    check("no filter → all active shops, unchanged behaviour", r.status === 200 && r.body?.shops?.length >= 3);

    r = await req("GET", `/api/shops?deliversTo=${khanYounis.id}`);
    const kyNames = (r.body?.shops || []).map((s) => s.name).sort();
    check("?deliversTo=Khan Younis → the 2 shops that cover it", r.status === 200 && kyNames.length === 2);
    check("...and they're the right two", kyNames[0] === "Other Shop" && kyNames[1] === "Shop A");

    r = await req("GET", `/api/shops?deliversTo=${rimal.id}`);
    check("?deliversTo=Rimal → only Shop B (fee 0)", r.body?.shops?.length === 1 && r.body.shops[0].name === "Shop B");

    r = await req("GET", `/api/shops?deliversTo=${nuseirat.id}`);
    check("?deliversTo=Nuseirat → nobody covers it any more", r.body?.shops?.length === 0);

    r = await req("GET", "/api/shops?deliversTo=abc");
    check("malformed area id → 400 (not a 500)", r.status === 400 && r.body?.error === "Invalid area id");

    // A shop's own profile shows its zones, so a customer can see the fee.
    r = await req("GET", `/api/shops/${shopA.id}`);
    check("GET /api/shops/:id includes populated deliveryZones", r.body?.shop?.deliveryZones?.[0]?.area?.name === "Khan Younis");
    check("...and still leaks no owner email", r.body?.shop?.owner?.email === undefined);

    // Zones are NOT added to the compact public projection, so the homepage
    // cards and search results are untouched by this feature.
    r = await req("GET", "/api/shops/top");
    check("/api/shops/top stays lean (no deliveryZones)", r.body?.shops?.[0]?.deliveryZones === undefined);

    // ============ GET /api/shops?owner= (slice 17.1b) ============
    // The public "all shops by this seller" page. `seller` owns Shop A, Shop B,
    // the CLOSED "Hidden Shop", and any shop earlier tests created for them, so
    // the expected names come from the database instead of a hard-coded list.
    console.log("\nGET /api/shops?owner= (all shops by one seller)");

    const sellerOpenNames = (await Shop.find({ owner: seller._id, isActive: true }))
      .map((s) => s.name)
      .sort();
    r = await req("GET", `/api/shops?owner=${seller._id}`);
    const byOwner = r.body?.shops || [];
    check(
      "public, no token → exactly that seller's OPEN shops",
      r.status === 200 && byOwner.map((s) => s.name).sort().join("|") === sellerOpenNames.join("|")
    );
    check("...including Shop A and Shop B", byOwner.some((s) => s.name === "Shop A") && byOwner.some((s) => s.name === "Shop B"));
    check("...but NOT their closed shop", !byOwner.some((s) => s.name === "Hidden Shop"));
    check("...and no other seller's shop", byOwner.every((s) => s.owner?._id === seller._id.toString()));
    check(
      "the owner shows ONLY their id and name (no email, no personal phone)",
      byOwner.every((s) => Object.keys(s.owner || {}).sort().join(",") === "_id,name" && s.owner.name === "Seller")
    );

    r = await req("GET", `/api/shops?owner=${otherSeller._id}`);
    check("the other seller → only their shop", r.status === 200 && r.body?.shops?.length === 1 && r.body.shops[0].name === "Other Shop");

    r = await req("GET", `/api/shops?owner=${customer._id}`);
    check("a customer's id (owns no shops) → [] and 200", r.status === 200 && r.body?.shops?.length === 0);

    r = await req("GET", `/api/shops?owner=${FAKE_ID}`);
    check("an id that doesn't exist → [] and 200", r.status === 200 && r.body?.shops?.length === 0);

    r = await req("GET", "/api/shops?owner=abc");
    check("malformed id → 400 Invalid seller id", r.status === 400 && r.body?.error === "Invalid seller id");

    r = await req("GET", `/api/shops?owner=${seller._id}&deliversTo=${khanYounis.id}`);
    check("combines with ?deliversTo= → only Shop A", r.status === 200 && r.body?.shops?.length === 1 && r.body.shops[0].name === "Shop A");

    r = await req("GET", `/api/shops?owner=${seller._id}&deliversTo=${nuseirat.id}`);
    check("...and an area none of theirs covers → []", r.status === 200 && r.body?.shops?.length === 0);

    // ============ Delivery at checkout (Step 13, slice 13.2) ============
    console.log("\nPOST /api/orders with deliveryMethod");
    // Zones right now: shopA → Khan Younis ₪3 · shopB → Rimal ₪0
    //                  otherShop → Khan Younis ₪7
    // orderListingA lives in shopA; orderListingB lives in otherShop.

    // Every order placed before this feature must still read correctly.
    r = await req("GET", `/api/orders/${shopAOrderId}`, { token: orderCustomerToken });
    check("orders created before delivery existed default to pickup", r.body?.order?.deliveryMethod === "pickup");
    check("...with fee 0 and no address (no migration needed)", r.body?.order?.deliveryFee === 0 && r.body?.order?.deliveryAddress === null);

    // Omitting deliveryMethod still means pickup.
    await addToCart(orderCustomerToken, orderListingA.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    check("omitting deliveryMethod → pickup, fee 0", r.status === 201 && r.body?.orders?.[0]?.deliveryMethod === "pickup" && r.body.orders[0].deliveryFee === 0);
    check("pickup total still equals subtotal", r.body?.orders?.[0]?.total === r.body?.orders?.[0]?.subtotal);

    // A delivery order needs somewhere to go.
    await addToCart(orderCustomerToken, orderListingA.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599", deliveryMethod: "delivery" },
    });
    check("delivery with no address → 400", r.status === 400 && r.body?.error === "Delivery address is required");

    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599", deliveryMethod: "delivery", address: { area: "abc" } },
    });
    check("malformed area id → 400", r.status === 400 && r.body?.error === "Invalid area id");

    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599", deliveryMethod: "delivery", address: { area: FAKE_ID } },
    });
    check("unknown area → 400 Area not found", r.status === 400 && r.body?.error === "Area not found");

    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599", deliveryMethod: "teleport", address: { area: khanYounis.id } },
    });
    check("bogus deliveryMethod → 400", r.status === 400);

    // shopA covers Khan Younis (₪3) but NOT Rimal.
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: {
        contactPhone: "0599",
        deliveryMethod: "delivery",
        address: { area: rimal.id, details: "Al-Wehda St" },
      },
    });
    check("shop doesn't cover that area → 409 with both names", r.status === 409 && r.body?.error === "Shop A does not deliver to Rimal");
    check("...code no_delivery_to_area", r.body?.code === "no_delivery_to_area");

    // The whole checkout was rejected, so the cart is untouched and retryable.
    r = await req("GET", "/api/cart", { token: orderCustomerToken });
    check("a rejected checkout leaves the cart intact", r.body?.cart?.items?.length === 1);

    // --- the happy path: delivery to an area the shop DOES cover ---
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: {
        contactPhone: "0599",
        deliveryMethod: "delivery",
        address: { area: khanYounis.id, details: "Building 12, 3rd floor" },
      },
    });
    const deliveryOrder = r.body?.orders?.[0];
    const deliveryOrderId = deliveryOrder?._id;
    check("delivery to a covered area → 201", r.status === 201);
    check("deliveryMethod recorded", deliveryOrder?.deliveryMethod === "delivery");
    check("fee resolved from the SHOP's zone (₪3)", deliveryOrder?.deliveryFee === 3);
    // NOTE the price is 99, not 10: the frozen-price section above raised this
    // listing to ₪99. That's the point — the ORDER froze 10, the LISTING moved on.
    check("total = subtotal + fee (99 + 3 = 102)", deliveryOrder?.subtotal === 99 && deliveryOrder?.total === 102);
    check("address stored with the area populated", deliveryOrder?.deliveryAddress?.area?.name === "Khan Younis");
    check("...and the free-text details kept", deliveryOrder?.deliveryAddress?.details === "Building 12, 3rd floor");

    // A fee of 0 is a real answer — free delivery — not "doesn't deliver".
    // shopB covers Rimal at ₪0. Its listing is oosListing... which is out of
    // stock, so give shopB a fresh in-stock listing to order.
    const freeDeliveryListing = await Listing.create({
      shop: shopB._id,
      product: orderProductB._id,
      price: 20,
    });
    await addToCart(orderCustomerToken, freeDeliveryListing.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: {
        contactPhone: "0599",
        deliveryMethod: "delivery",
        address: { area: rimal.id },
      },
    });
    check("₪0 zone means FREE delivery, not 'no delivery' → 201", r.status === 201);
    check("fee 0, total unchanged from subtotal", r.body?.orders?.[0]?.deliveryFee === 0 && r.body?.orders?.[0]?.total === 20);

    // Per-shop fees: one checkout spanning two shops resolves each separately.
    await addToCart(orderCustomerToken, orderListingA.id, 1); // shopA, KY ₪3
    await addToCart(orderCustomerToken, orderListingB.id, 1); // otherShop, KY ₪7
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: {
        contactPhone: "0599",
        deliveryMethod: "delivery",
        address: { area: khanYounis.id },
      },
    });
    const feeByShop = {};
    (r.body?.orders || []).forEach((o) => { feeByShop[o.shop.name] = o.deliveryFee; });
    check("two shops in one checkout → 2 orders", r.body?.orders?.length === 2);
    check("each order carries ITS OWN shop's fee (3 and 7)", feeByShop["Shop A"] === 3 && feeByShop["Other Shop"] === 7);

    // ============ The `delivering` status ============
    console.log("\nPATCH /api/orders/:id/status — the delivering step");

    // On a PICKUP order, `delivering` isn't a move that exists for anyone.
    await addToCart(orderCustomerToken, orderListingA.id, 1);
    r = await req("POST", "/api/orders", {
      token: orderCustomerToken,
      body: { contactPhone: "0599" },
    });
    const pickupOrderId = r.body?.orders?.[0]?._id;
    await req("PATCH", `/api/orders/${pickupOrderId}/status`, { token: sellerToken, body: { status: "accepted" } });
    await req("PATCH", `/api/orders/${pickupOrderId}/status`, { token: sellerToken, body: { status: "ready" } });

    r = await req("PATCH", `/api/orders/${pickupOrderId}/status`, {
      token: sellerToken,
      body: { status: "delivering" },
    });
    check("PICKUP order can't go to delivering → 409", r.status === 409 && r.body?.error === "Cannot change a ready order to delivering");

    r = await req("PATCH", `/api/orders/${pickupOrderId}/status`, {
      token: adminToken,
      body: { status: "delivering" },
    });
    check("...not even for an admin (it's illegal, not forbidden)", r.status === 409);

    r = await req("PATCH", `/api/orders/${pickupOrderId}/status`, {
      token: sellerToken,
      body: { status: "completed" },
    });
    check("a pickup order still goes ready → completed → 200", r.status === 200 && r.body?.order?.status === "completed");

    // On a DELIVERY order, the extra step exists.
    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, { token: sellerToken, body: { status: "accepted" } });
    check("delivery order: pending → accepted", r.status === 200);
    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, { token: sellerToken, body: { status: "ready" } });
    check("delivery order: accepted → ready", r.status === 200);

    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, {
      token: orderCustomerToken,
      body: { status: "delivering" },
    });
    check("the customer can't mark it delivering → 403 (their move, no)", r.status === 403);

    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, {
      token: sellerToken,
      body: { status: "delivering" },
    });
    check("DELIVERY order: ready → delivering → 200", r.status === 200 && r.body?.order?.status === "delivering");

    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, {
      token: sellerToken,
      body: { status: "ready" },
    });
    check("can't go backwards from delivering → 409", r.status === 409);

    r = await req("PATCH", `/api/orders/${deliveryOrderId}/status`, {
      token: sellerToken,
      body: { status: "completed" },
    });
    check("delivering → completed → 200", r.status === 200 && r.body?.order?.status === "completed");

    r = await req("GET", "/api/orders?status=delivering", { token: orderCustomerToken });
    check("?status=delivering is now a valid filter", r.status === 200);

    // ============ Seller dashboard: /api/seller (slice 17.1) ============
    // Its own small world, so the counts below are exact: a new seller with an
    // OPEN shop (two items, one out of stock) and a CLOSED shop (one item), plus
    // one item of the same product at someone else's shop that must never show.
    console.log("\n/api/seller: sellers only (router-level guard)");

    const dashSeller = await User.create({
      name: "Dash Seller",
      email: "dash-seller@test.com",
      passwordHash: "x",
      role: "seller",
    });
    const dashToken = tokenFor(dashSeller);
    const dashArea = await Area.create({ name: "Dash Area", nameAr: "منطقة", slug: "dash-area" });
    const dashOpenShop = await Shop.create({
      owner: dashSeller._id,
      name: "Dash Open",
      phone: "10",
      category: category._id,
      deliveryZones: [{ area: dashArea._id, fee: 5 }],
    });
    const dashClosedShop = await Shop.create({
      owner: dashSeller._id,
      name: "Dash Closed",
      phone: "11",
      isActive: false,
    });
    const [dashP1, dashP2, dashP3] = await Product.create([
      { name: "Dash Rice", nameAr: "أرز", category: category._id },
      { name: "Dash Oil", nameAr: "زيت", category: category._id },
      { name: "Dash Tea", nameAr: "شاي", category: category._id },
    ]);
    // Created one at a time, so "newest first" is a known order: P3, P2, P1.
    await Listing.create({ shop: dashOpenShop._id, product: dashP1._id, price: 10 });
    await Listing.create({ shop: dashOpenShop._id, product: dashP2._id, price: 20, inStock: false });
    const dashClosedListing = await Listing.create({ shop: dashClosedShop._id, product: dashP3._id, price: 30 });
    const notMineListing = await Listing.create({ shop: otherShop._id, product: dashP1._id, price: 11 });

    r = await req("GET", "/api/seller/shops");
    check("no token → 401", r.status === 401);
    r = await req("GET", "/api/seller/shops", { token: customerToken });
    check("a customer → 403", r.status === 403);
    r = await req("GET", "/api/seller/shops", { token: adminToken });
    check("an admin → 403 (admins use /api/admin)", r.status === 403);
    r = await req("GET", "/api/seller/nothing-here", { token: customerToken });
    check("even an unknown /api/seller path → 403 for a non-seller", r.status === 403);

    console.log("\nGET /api/seller/shops (my shops)");
    r = await req("GET", "/api/seller/shops", { token: dashToken });
    const myShops = r.body?.shops || [];
    check("200 with exactly my 2 shops", r.status === 200 && myShops.length === 2);
    check("oldest first (the sign-up shop comes first)", myShops[0]?.name === "Dash Open" && myShops[1]?.name === "Dash Closed");
    check("the CLOSED shop is included (the public list hides it)", myShops[1]?.isActive === false);
    check("another seller's shop never appears", !myShops.some((s) => s.name === "Other Shop"));
    check("delivery zones come with the area's name", myShops[0]?.deliveryZones?.[0]?.area?.name === "Dash Area" && myShops[0].deliveryZones[0].fee === 5);
    check("the category is populated", myShops[0]?.category?.name === "Grocery");
    check("isVerified is there for the dashboard badge", myShops[0]?.isVerified === false);

    r = await req("GET", "/api/seller/shops", { token: tokenFor(shoplessSeller) });
    check("a seller with no shops → [] and 200 (not an error)", r.status === 200 && Array.isArray(r.body?.shops) && r.body.shops.length === 0);

    console.log("\nGET /api/seller/listings (my items)");
    r = await req("GET", "/api/seller/listings", { token: dashToken });
    let myItems = r.body?.listings || [];
    check("paginated shape { listings, page, limit, total }", r.status === 200 && r.body?.page === 1 && typeof r.body?.limit === "number");
    check("all 3 of my items, across both shops", r.body?.total === 3 && myItems.length === 3);
    check("newest first", myItems.map((l) => l.product?.name).join(",") === "Dash Tea,Dash Oil,Dash Rice");
    check("the closed shop's item is included, marked closed", myItems[0]?._id === dashClosedListing._id.toString() && myItems[0]?.shop?.isActive === false);
    check("each item shows its shop's name", myItems[1]?.shop?.name === "Dash Open");
    check("each item shows its product", myItems[1]?.product?.nameAr === "زيت" && typeof myItems[1]?.product?.imageUrl === "string");
    check("the same product at someone else's shop never shows", !myItems.some((l) => l._id === notMineListing._id.toString()));

    r = await req("GET", `/api/seller/listings?shop=${dashOpenShop._id}`, { token: dashToken });
    check("?shop= one of my shops → only its 2 items", r.status === 200 && r.body?.total === 2 && r.body.listings.every((l) => l.shop?.name === "Dash Open"));

    r = await req("GET", `/api/seller/listings?shop=${dashClosedShop._id}`, { token: dashToken });
    check("?shop= my CLOSED shop works too", r.status === 200 && r.body?.total === 1);

    r = await req("GET", `/api/seller/listings?shop=${otherShop._id}`, { token: dashToken });
    check("?shop= someone else's shop → 403", r.status === 403);

    r = await req("GET", "/api/seller/listings?shop=banana", { token: dashToken });
    check("?shop= malformed → 400 Invalid shop id", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("GET", "/api/seller/listings?inStock=false", { token: dashToken });
    check("?inStock=false → only the out-of-stock item", r.status === 200 && r.body?.total === 1 && r.body.listings[0]?.product?.name === "Dash Oil");

    r = await req("GET", "/api/seller/listings?inStock=true", { token: dashToken });
    check("?inStock=true → the 2 in-stock items", r.status === 200 && r.body?.total === 2);

    r = await req("GET", "/api/seller/listings?inStock=yes", { token: dashToken });
    check("?inStock=yes → 400", r.status === 400 && r.body?.error === "inStock must be true or false");

    r = await req("GET", `/api/seller/listings?shop=${dashOpenShop._id}&inStock=true`, { token: dashToken });
    check("?shop and ?inStock combine", r.status === 200 && r.body?.total === 1 && r.body.listings[0]?.product?.name === "Dash Rice");

    r = await req("GET", "/api/seller/listings?limit=1&page=2", { token: dashToken });
    check("pagination: page 2 of 1-per-page is the 2nd newest, total unchanged", r.status === 200 && r.body?.listings?.length === 1 && r.body.listings[0]?.product?.name === "Dash Oil" && r.body?.total === 3);

    r = await req("GET", "/api/seller/listings", { token: tokenFor(shoplessSeller) });
    check("a seller with no shops → empty page, 200", r.status === 200 && r.body?.total === 0);

    // ============ Seller dashboard: old prices (slice 17.2) ============
    console.log("\nOld prices: priceConfirmedAt + ?staleDays=");
    const DAY_MS = 24 * 60 * 60 * 1000;
    const daysAgo = (n) => new Date(Date.now() - n * DAY_MS);
    const isRecent = (date) => date && Date.now() - new Date(date).getTime() < 60 * 1000;
    const itemNames = (res) => (res.body?.listings || []).map((l) => l.product?.name).join(",");
    const riceListing = await Listing.findOne({ shop: dashOpenShop._id, product: dashP1._id });
    const oilListing = await Listing.findOne({ shop: dashOpenShop._id, product: dashP2._id });

    // The 3 dash items were written straight to the database, just like
    // listings made before this field existed: nothing confirmed.
    check("an older listing reads as never confirmed (null, not 'now')", riceListing.priceConfirmedAt === null);

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("never-confirmed items count as old → all 3", r.status === 200 && r.body?.total === 3);

    const dashP4 = await Product.create({ name: "Dash Sugar", nameAr: "سكر", category: category._id });
    r = await req("POST", `/api/shops/${dashOpenShop._id}/listings`, {
      token: dashToken,
      body: { product: dashP4._id.toString(), price: 7 },
    });
    const sugarId = r.body?.listing?._id;
    check("a NEW listing is confirmed right away", r.status === 201 && isRecent(r.body?.listing?.priceConfirmedAt));

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("...so it's NOT in the old-prices list (still 3)", r.body?.total === 3 && !r.body.listings.some((l) => l._id === sugarId));

    // Now: tea never confirmed · rice 5 days ago · oil 2 days ago · sugar just now.
    await Listing.updateOne({ _id: riceListing._id }, { priceConfirmedAt: daysAgo(5) });
    await Listing.updateOne({ _id: oilListing._id }, { priceConfirmedAt: daysAgo(2) });

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("?staleDays=3 → tea (never) and rice (5 days), not oil (2 days)", r.status === 200 && r.body?.total === 2);
    check("...oldest first: never-confirmed at the top", itemNames(r) === "Dash Tea,Dash Rice");

    r = await req("GET", "/api/seller/listings?staleDays=1", { token: dashToken });
    check("?staleDays=1 → oil joins them, still oldest first", itemNames(r) === "Dash Tea,Dash Rice,Dash Oil");

    r = await req("GET", "/api/seller/listings?staleDays=10", { token: dashToken });
    check("?staleDays=10 → only the never-confirmed tea", itemNames(r) === "Dash Tea");

    r = await req("GET", `/api/seller/listings?shop=${dashOpenShop._id}&staleDays=3`, { token: dashToken });
    check("combines with ?shop= → only rice", r.body?.total === 1 && itemNames(r) === "Dash Rice");

    r = await req("GET", "/api/seller/listings?staleDays=1&inStock=false", { token: dashToken });
    check("combines with ?inStock= → only the out-of-stock oil", r.body?.total === 1 && itemNames(r) === "Dash Oil");

    for (const bad of ["0", "61", "abc", "2.5"]) {
      r = await req("GET", `/api/seller/listings?staleDays=${bad}`, { token: dashToken });
      check(`?staleDays=${bad} → 400`, r.status === 400 && r.body?.error === "staleDays must be a whole number from 1 to 60");
    }

    r = await req("PATCH", `/api/listings/${riceListing._id}`, { token: dashToken, body: { price: 10 } });
    check("PATCH with the SAME price → 200, confirmed now", r.status === 200 && r.body?.listing?.price === 10 && isRecent(r.body?.listing?.priceConfirmedAt));

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("...so rice leaves the old-prices list", itemNames(r) === "Dash Tea");

    await Listing.updateOne({ _id: oilListing._id }, { priceConfirmedAt: daysAgo(5) });
    r = await req("PATCH", `/api/listings/${oilListing._id}`, { token: dashToken, body: { inStock: true } });
    check("PATCH with only inStock → 200, but the price is NOT confirmed", r.status === 200 && !isRecent(r.body?.listing?.priceConfirmedAt));

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("...so oil is still in the old-prices list", itemNames(r) === "Dash Tea,Dash Oil");

    console.log("\nPOST /api/seller/listings/confirm");
    const confirmUrl = "/api/seller/listings/confirm";

    r = await req("POST", confirmUrl, { body: { shop: dashOpenShop._id.toString() } });
    check("no token → 401", r.status === 401);
    r = await req("POST", confirmUrl, { token: customerToken, body: { shop: dashOpenShop._id.toString() } });
    check("a customer → 403", r.status === 403);

    r = await req("POST", confirmUrl, { token: dashToken, body: {} });
    check("neither listingIds nor shop → 400", r.status === 400 && r.body?.error === "Send either listingIds or shop");
    r = await req("POST", confirmUrl, {
      token: dashToken,
      body: { listingIds: [oilListing._id.toString()], shop: dashOpenShop._id.toString() },
    });
    check("both → 400", r.status === 400 && r.body?.error === "Send either listingIds or shop");
    r = await req("POST", confirmUrl, { token: dashToken, body: { listingIds: [] } });
    check("an empty list → 400", r.status === 400 && r.body?.error === "listingIds must not be empty");
    r = await req("POST", confirmUrl, { token: dashToken, body: { listingIds: "abc" } });
    check("listingIds that isn't a list → 400", r.status === 400);
    r = await req("POST", confirmUrl, { token: dashToken, body: { listingIds: ["banana"] } });
    check("a malformed listing id → 400 Invalid listing id", r.status === 400 && r.body?.error === "Invalid listing id");
    r = await req("POST", confirmUrl, {
      token: dashToken,
      body: { listingIds: Array(201).fill(oilListing._id.toString()) },
    });
    check("more than 200 ids → 400", r.status === 400 && r.body?.error === "Too many listings (max 200 at a time)");
    r = await req("POST", confirmUrl, { token: dashToken, body: { shop: "" } });
    check("shop: \"\" → 400 (it must NOT mean 'all my shops')", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("POST", confirmUrl, { token: dashToken, body: { shop: "banana" } });
    check("a malformed shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("POST", confirmUrl, { token: dashToken, body: { shop: otherShop._id.toString() } });
    check("someone else's shop → 403", r.status === 403);

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("none of those bad requests confirmed anything", itemNames(r) === "Dash Tea,Dash Oil");

    r = await req("POST", confirmUrl, {
      token: dashToken,
      body: { listingIds: [oilListing._id.toString(), notMineListing._id.toString(), FAKE_ID] },
    });
    check("by ids: only MY listing counts → { confirmed: 1 }", r.status === 200 && r.body?.confirmed === 1);
    const notMineAfter = await Listing.findById(notMineListing._id);
    check("...someone else's listing was NOT touched", notMineAfter.priceConfirmedAt === null);
    const oilAfter = await Listing.findById(oilListing._id);
    check("...mine is confirmed now, and its price is unchanged", isRecent(oilAfter.priceConfirmedAt) && oilAfter.price === 20);

    r = await req("POST", confirmUrl, { token: dashToken, body: { shop: dashClosedShop._id.toString() } });
    check("by shop: every item of my (closed) shop → { confirmed: 1 }", r.status === 200 && r.body?.confirmed === 1);

    r = await req("GET", "/api/seller/listings?staleDays=3", { token: dashToken });
    check("...and now no old prices are left", r.status === 200 && r.body?.total === 0);

    r = await req("POST", confirmUrl, { token: dashToken, body: { shop: dashOpenShop._id.toString() } });
    check("confirming a shop again just re-counts its 3 items (fine to repeat)", r.status === 200 && r.body?.confirmed === 3);

    console.log("\nGET /api/products/:id/listings shows when each price was checked");
    r = await req("GET", `/api/products/${dashP1._id}/listings`);
    const compareRows = r.body?.listings || [];
    const dashRow = compareRows.find((l) => l.shop?.name === "Dash Open");
    const otherRow = compareRows.find((l) => l.shop?.name === "Other Shop");
    check("every row carries priceConfirmedAt", compareRows.length === 2 && compareRows.every((l) => "priceConfirmedAt" in l));
    check("the confirmed shop shows a recent date", isRecent(dashRow?.priceConfirmedAt));
    check("a never-confirmed price shows null", otherRow?.priceConfirmedAt === null);

    // ============ Gaza time (slice 17.3) ============
    // Fixed moments, so these never depend on when the tests run.
    console.log("\nutils/gazaTime: when does a day start in Gaza?");
    const { startOfGazaDay } = require("../utils/gazaTime");
    const gazaStart = (daysAgo, now) => startOfGazaDay(daysAgo, new Date(now)).toISOString();

    check(
      "23:30 UTC is already 01:30 the next day in Gaza (winter, UTC+2)",
      gazaStart(0, "2026-11-19T23:30:00Z") === "2026-11-19T22:00:00.000Z"
    );
    check("21:30 UTC is still 23:30 the same day in Gaza", gazaStart(0, "2026-11-19T21:30:00Z") === "2026-11-18T22:00:00.000Z");
    check("in summer (UTC+3) Gaza midnight is 21:00 UTC", gazaStart(0, "2026-07-15T12:00:00Z") === "2026-07-14T21:00:00.000Z");
    check("6 days back crosses into the previous month", gazaStart(6, "2026-12-03T10:00:00Z") === "2026-11-26T22:00:00.000Z");
    check(
      "counting back across the end of summer time uses the summer offset",
      gazaStart(3, "2026-10-25T10:00:00Z") === "2026-10-21T21:00:00.000Z"
    );
    check("exactly midnight in Gaza is the start of that day", gazaStart(0, "2026-11-19T22:00:00Z") === "2026-11-19T22:00:00.000Z");

    // ============ Seller dashboard: number cards (slice 17.3) ============
    // A fresh seller with two shops, and orders placed at KNOWN moments around
    // Gaza midnight, so every number below has one exact right answer.
    console.log("\nGET /api/seller/stats (the number cards)");

    const statsSeller = await User.create({
      name: "Stats Seller",
      email: "stats-seller@test.com",
      passwordHash: "x",
      role: "seller",
    });
    const statsToken = tokenFor(statsSeller);
    const statsShopA = await Shop.create({ owner: statsSeller._id, name: "Stats A", phone: "20" });
    const statsShopB = await Shop.create({ owner: statsSeller._id, name: "Stats B", phone: "21" });
    // Created in this order, so their ids are in this order too (ties sort by id).
    const [sRice, sOil, sTea, sSugar] = await Product.create([
      { name: "Stats Rice", nameAr: "أرز", category: category._id, unit: "1kg" },
      { name: "Stats Oil", nameAr: "زيت", category: category._id },
      { name: "Stats Tea", nameAr: "شاي", category: category._id },
      { name: "Stats Sugar", nameAr: "سكر", category: category._id },
    ]);
    // Items: rice + tea confirmed now · oil out of stock, never confirmed ·
    // sugar (shop B) confirmed 5 days ago. So 4 items, 1 out of stock, 2 old.
    const sRiceL = await Listing.create({ shop: statsShopA._id, product: sRice._id, price: 10, priceConfirmedAt: new Date() });
    const sOilL = await Listing.create({ shop: statsShopA._id, product: sOil._id, price: 20, inStock: false });
    const sTeaL = await Listing.create({ shop: statsShopA._id, product: sTea._id, price: 2, priceConfirmedAt: new Date() });
    const sSugarL = await Listing.create({ shop: statsShopB._id, product: sSugar._id, price: 19.99, priceConfirmedAt: daysAgo(5) });

    const minutesAfter = (date, minutes) => new Date(date.getTime() + minutes * 60 * 1000);
    const todayStart = startOfGazaDay(0);

    // lines = [[listing, product, quantity, price], ...]
    async function makeOrder(shop, status, lines, createdAt, updatedAt = createdAt) {
      const items = lines.map(([listing, product, quantity, price]) => ({
        listing: listing._id,
        product: product._id,
        productName: product.name,
        productNameAr: product.nameAr,
        unit: product.unit,
        priceAtOrder: price,
        quantity,
      }));
      const subtotal = items.reduce((sum, i) => sum + i.priceAtOrder * i.quantity, 0);
      const order = await Order.create({
        customer: customer._id,
        shop: shop._id,
        items,
        subtotal,
        total: subtotal,
        status,
        contactPhone: "1",
      });
      // Mongoose stamps createdAt/updatedAt with "now" itself. To put an order in
      // the past we overwrite them through the raw MongoDB collection, which
      // skips Mongoose (and its timestamps) entirely.
      await Order.collection.updateOne({ _id: order._id }, { $set: { createdAt, updatedAt } });
      return order;
    }

    // Shop A
    await makeOrder(statsShopA, "pending", [[sRiceL, sRice, 1, 10]], minutesAfter(todayStart, 1)); // placed today
    await makeOrder(
      statsShopA, "completed", [[sRiceL, sRice, 3, 10], [sOilL, sOil, 1, 20]], // ₪50
      minutesAfter(startOfGazaDay(2), 600), minutesAfter(todayStart, 2) // placed 2 days ago, completed today
    );
    await makeOrder(
      statsShopA, "completed", [[sRiceL, sRice, 2, 12.75]], // ₪25.50
      minutesAfter(startOfGazaDay(10), 60), minutesAfter(startOfGazaDay(5), 60) // completed 5 days ago
    );
    await makeOrder(statsShopA, "cancelled", [[sOilL, sOil, 10, 4]], minutesAfter(todayStart, -30)); // 23:30 YESTERDAY in Gaza
    await makeOrder(
      statsShopA, "completed", [[sTeaL, sTea, 50, 2]], // ₪100, but long ago
      minutesAfter(startOfGazaDay(40), 60), minutesAfter(startOfGazaDay(35), 60)
    );
    // Shop B
    await makeOrder(statsShopB, "accepted", [[sSugarL, sSugar, 1, 15]], minutesAfter(startOfGazaDay(3), 60));
    await makeOrder(statsShopB, "completed", [[sSugarL, sSugar, 1, 19.99]], minutesAfter(todayStart, 3), minutesAfter(todayStart, 4));
    // Someone else's shop: a big completed order today that must never count.
    await makeOrder(otherShop, "completed", [[notMineListing, dashP1, 1, 999]], minutesAfter(todayStart, 5));

    r = await req("GET", "/api/seller/stats", { token: customerToken });
    check("a customer → 403", r.status === 403);
    r = await req("GET", "/api/seller/stats", { token: adminToken });
    check("an admin → 403 (admins get their own numbers later)", r.status === 403);

    r = await req("GET", "/api/seller/stats", { token: statsToken });
    let stats = r.body || {};
    check("200 with { orders, completedValue, topProducts, listings }", r.status === 200 && stats.orders && stats.completedValue && Array.isArray(stats.topProducts) && stats.listings);
    check(
      "orders per status, all time, all 6 keys",
      JSON.stringify(stats.orders?.byStatus) ===
        JSON.stringify({ pending: 1, accepted: 1, ready: 0, delivering: 0, completed: 4, cancelled: 1 })
    );
    check("placed today → 2", stats.orders?.today === 2);
    check("...the one at 23:30 last night (Gaza) is NOT today", stats.orders?.today === 2 && stats.orders?.last7Days === 5);
    check("placed in the last 7 days → 5", stats.orders?.last7Days === 5);
    check("placed in the last 30 days → 6 (the 40-day-old one isn't)", stats.orders?.last30Days === 6);
    check("value completed today → ₪69.99 (50 + 19.99)", stats.completedValue?.today === 69.99);
    check("...last 7 days → ₪95.49 (adds the one completed 5 days ago)", stats.completedValue?.last7Days === 95.49);
    check("...last 30 days → ₪95.49 (the one from 35 days ago is out)", stats.completedValue?.last30Days === 95.49);
    check("pending, accepted and cancelled orders add NO value (or 69.99 would be higher)", stats.completedValue?.today === 69.99);
    check("someone else's ₪999 order never counts", stats.completedValue?.today < 999);
    check(
      "top products: completed orders of the last 30 days, most sold first",
      stats.topProducts.map((p) => `${p.productName}:${p.quantity}`).join(",") === "Stats Rice:5,Stats Oil:1,Stats Sugar:1"
    );
    check("...the cancelled 10 oil and the old 50 tea don't count", !stats.topProducts.some((p) => p.productName === "Stats Tea") && stats.topProducts[1]?.quantity === 1);
    check(
      "...each shows the product id, both names and the unit",
      stats.topProducts[0]?.product === sRice._id.toString() && stats.topProducts[0]?.productNameAr === "أرز" && stats.topProducts[0]?.unit === "1kg"
    );
    check(
      "item cards: 4 items, 1 out of stock, 2 old prices (3 days)",
      JSON.stringify(stats.listings) === JSON.stringify({ total: 4, outOfStock: 1, stale: 2, staleDays: 3 })
    );

    r = await req("GET", `/api/seller/stats?shop=${statsShopB._id}`, { token: statsToken });
    stats = r.body || {};
    check(
      "?shop= one shop: only its orders",
      r.status === 200 && stats.orders?.byStatus?.accepted === 1 && stats.orders?.byStatus?.completed === 1 && stats.orders?.byStatus?.pending === 0
    );
    check("...placed today 1, last 7 days 2", stats.orders?.today === 1 && stats.orders?.last7Days === 2);
    check("...value today ₪19.99", stats.completedValue?.today === 19.99);
    check("...top products: only sugar", stats.topProducts.length === 1 && stats.topProducts[0]?.productName === "Stats Sugar");
    check("...its items: 1 item, 1 old price", stats.listings?.total === 1 && stats.listings?.stale === 1 && stats.listings?.outOfStock === 0);

    r = await req("GET", `/api/seller/stats?shop=${otherShop._id}`, { token: statsToken });
    check("?shop= someone else's shop → 403", r.status === 403);
    r = await req("GET", "/api/seller/stats?shop=banana", { token: statsToken });
    check("?shop= malformed → 400", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("GET", "/api/seller/stats", { token: tokenFor(shoplessSeller) });
    stats = r.body || {};
    check(
      "a seller with no shops → zeros everywhere, not an error",
      r.status === 200 &&
        Object.values(stats.orders?.byStatus || { x: 1 }).every((n) => n === 0) &&
        Object.keys(stats.orders.byStatus).length === 6 &&
        stats.orders.today === 0 &&
        stats.completedValue.last30Days === 0 &&
        stats.topProducts.length === 0 &&
        stats.listings.total === 0
    );

    // ============ Admin: shops (slice 17.4) ============
    console.log("\nPOST /api/shops is for sellers only now");

    r = await req("POST", "/api/shops", { token: adminToken, body: { name: "Admin Owned", phone: "30" } });
    check("an admin → 403 (the admin would have ended up owning the shop)", r.status === 403);

    r = await req("POST", "/api/shops", {
      token: dashToken,
      body: { name: "Dash Third", phone: "12", owner: admin._id.toString(), isVerified: true },
    });
    const dashThirdId = r.body?.shop?._id;
    check("a seller → 201, owned by the seller (a body `owner` is ignored)", r.status === 201 && r.body?.shop?.owner === dashSeller._id.toString());
    check("...and can't make it verified on the way in", r.body?.shop?.isVerified === false);

    r = await req("PATCH", `/api/shops/${dashThirdId}`, { token: dashToken, body: { isVerified: true } });
    check("...nor afterwards with PATCH /api/shops/:id", r.status === 200 && r.body?.shop?.isVerified === false);

    console.log("\nPOST /api/admin/users/:id/shops (a shop FOR a seller)");
    const userShopsUrl = (id) => `/api/admin/users/${id}/shops`;

    r = await req("POST", userShopsUrl(dashSeller._id), { token: dashToken, body: { name: "X", phone: "1" } });
    check("a seller → 403", r.status === 403);

    r = await req("POST", userShopsUrl(dashSeller._id), {
      token: adminToken,
      body: {
        name: "Admin Made",
        phone: "31",
        area: "Zeitoun Test",
        category: category._id.toString(),
        owner: admin._id.toString(),
        isVerified: true,
      },
    });
    const adminMadeId = r.body?.shop?._id;
    check("201, owned by the seller named in the URL", r.status === 201 && r.body?.shop?.owner === dashSeller._id.toString());
    check("...not by the admin, and not verified, whatever the body says", r.body?.shop?.isVerified === false);

    r = await req("GET", "/api/seller/shops", { token: dashToken });
    check("...and it shows up in the seller's own dashboard", r.body?.shops?.some((s) => s._id === adminMadeId));

    r = await req("POST", userShopsUrl(customer._id), { token: adminToken, body: { name: "X", phone: "1" } });
    check("for a customer → 400", r.status === 400 && r.body?.error === "Only a seller can own a shop");
    r = await req("POST", userShopsUrl(admin._id), { token: adminToken, body: { name: "X", phone: "1" } });
    check("for an admin → 400", r.status === 400 && r.body?.error === "Only a seller can own a shop");
    r = await req("POST", userShopsUrl("banana"), { token: adminToken, body: { name: "X", phone: "1" } });
    check("malformed user id → 400", r.status === 400 && r.body?.error === "Invalid user id");
    r = await req("POST", userShopsUrl(FAKE_ID), { token: adminToken, body: { name: "X", phone: "1" } });
    check("unknown user → 404", r.status === 404 && r.body?.error === "User not found");
    r = await req("POST", userShopsUrl(dashSeller._id), { token: adminToken, body: { phone: "1" } });
    check("the same shop rules: no name → 400", r.status === 400 && r.body?.error === "Shop name is required");
    r = await req("POST", userShopsUrl(dashSeller._id), { token: adminToken, body: { name: "X", phone: "1", category: "banana" } });
    check("...a malformed category → 400", r.status === 400 && r.body?.error === "Invalid category id");
    r = await req("POST", userShopsUrl(dashSeller._id), { token: adminToken, body: { name: "X", phone: "1", category: FAKE_ID } });
    check("...an unknown category → 400", r.status === 400 && r.body?.error === "Category not found");

    console.log("\nGET /api/admin/shops (every shop)");

    r = await req("GET", "/api/admin/shops", { token: dashToken });
    check("a seller → 403", r.status === 403);

    r = await req("GET", "/api/admin/shops", { token: adminToken });
    const adminShopsFirst = r.body?.shops?.[0];
    check(
      "200, paginated, counting EVERY shop (open and closed)",
      r.status === 200 && r.body?.page === 1 && r.body?.total === (await Shop.countDocuments())
    );
    check("newest first", adminShopsFirst?._id === adminMadeId);
    check(
      "the owner comes with name, email, phone and status, and no password hash",
      adminShopsFirst?.owner?.email === "dash-seller@test.com" &&
        "status" in (adminShopsFirst?.owner || {}) &&
        adminShopsFirst?.owner?.passwordHash === undefined
    );
    check("the category is populated", adminShopsFirst?.category?.name === "Grocery");

    r = await req("GET", "/api/admin/shops?isActive=false&limit=50", { token: adminToken });
    check(
      "?isActive=false → only the closed shops",
      r.body?.total === (await Shop.countDocuments({ isActive: false })) &&
        r.body.shops.every((s) => s.isActive === false) &&
        r.body.shops.some((s) => s.name === "Hidden Shop")
    );
    r = await req("GET", "/api/admin/shops?isActive=true", { token: adminToken });
    check("?isActive=true → only the open ones", r.body?.total === (await Shop.countDocuments({ isActive: true })));

    r = await req("GET", `/api/admin/shops?owner=${dashSeller._id}`, { token: adminToken });
    check("?owner= → that seller's 4 shops, closed one included", r.body?.total === 4 && r.body.shops.some((s) => s.name === "Dash Closed"));

    r = await req("GET", "/api/admin/shops?q=zeitoun", { token: adminToken });
    check("?q= matches the area too", r.body?.total === 1 && r.body.shops[0]?.name === "Admin Made");
    // Two closed shops have "hidden" in their name: "Hidden Shop" and the global
    // search tests' "Zqshop Hidden". The public search would find neither.
    r = await req("GET", "/api/admin/shops?q=hidden", { token: adminToken });
    check(
      "?q= finds closed shops by name (both 'hidden' ones)",
      r.body?.total === 2 &&
        r.body.shops.every((s) => s.isActive === false) &&
        r.body.shops.some((s) => s.name === "Hidden Shop")
    );
    r = await req("GET", "/api/admin/shops?q=(", { token: adminToken });
    check("?q=( is searched literally, not a 500", r.status === 200);

    r = await req("GET", "/api/admin/shops?isActive=maybe", { token: adminToken });
    check("?isActive=maybe → 400", r.status === 400 && r.body?.error === "isActive must be true or false");
    r = await req("GET", "/api/admin/shops?isVerified=1", { token: adminToken });
    check("?isVerified=1 → 400", r.status === 400 && r.body?.error === "isVerified must be true or false");
    r = await req("GET", "/api/admin/shops?owner=abc", { token: adminToken });
    check("?owner=abc → 400", r.status === 400 && r.body?.error === "Invalid owner id");

    r = await req("GET", "/api/admin/shops?limit=2&page=2", { token: adminToken });
    check("pagination: 2 per page, total unchanged", r.body?.shops?.length === 2 && r.body?.total === (await Shop.countDocuments()));

    console.log("\nPATCH /api/admin/shops/:id/verify (the verified badge)");
    const verifyUrl = (id) => `/api/admin/shops/${id}/verify`;

    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: dashToken, body: { isVerified: true } });
    check("a seller → 403 (they can't verify themselves)", r.status === 403);
    r = await req("PATCH", verifyUrl("banana"), { token: adminToken, body: { isVerified: true } });
    check("malformed shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("PATCH", verifyUrl(FAKE_ID), { token: adminToken, body: { isVerified: true } });
    check("unknown shop → 404", r.status === 404);
    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: adminToken, body: {} });
    check("no isVerified → 400", r.status === 400 && r.body?.error === "isVerified must be true or false");
    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: adminToken, body: { isVerified: "yes" } });
    check("isVerified: \"yes\" → 400 (must be a real true/false)", r.status === 400);

    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: adminToken, body: { isVerified: true } });
    check("verify → 200, isVerified true", r.status === 200 && r.body?.shop?.isVerified === true);
    check("...the reply has the same shape as the list (owner's email)", r.body?.shop?.owner?.email === "dash-seller@test.com");

    r = await req("GET", `/api/shops/${dashOpenShop._id}`);
    check("customers see the badge on the shop page", r.body?.shop?.isVerified === true);
    r = await req("GET", `/api/products/${dashP1._id}/listings`);
    const badgeRows = r.body?.listings || [];
    check(
      "...and in the price comparison (verified shop true, the other false)",
      badgeRows.find((l) => l.shop?.name === "Dash Open")?.shop?.isVerified === true &&
        badgeRows.find((l) => l.shop?.name === "Other Shop")?.shop?.isVerified === false
    );
    r = await req("GET", "/api/seller/shops", { token: dashToken });
    check("...and the seller sees it in their dashboard", r.body?.shops?.find((s) => s.name === "Dash Open")?.isVerified === true);

    r = await req("GET", "/api/admin/shops?isVerified=true", { token: adminToken });
    check("?isVerified=true → the verified shops", r.body?.total === (await Shop.countDocuments({ isVerified: true })) && r.body.shops.some((s) => s.name === "Dash Open"));

    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: adminToken, body: { isVerified: true } });
    check("verifying twice is fine → 200, still true", r.status === 200 && r.body?.shop?.isVerified === true);
    r = await req("PATCH", verifyUrl(dashClosedShop._id), { token: adminToken, body: { isVerified: true } });
    check("a closed shop can be verified too", r.status === 200 && r.body?.shop?.isVerified === true);

    r = await req("PATCH", verifyUrl(dashOpenShop._id), { token: adminToken, body: { isVerified: false } });
    check("un-verify → 200, isVerified false", r.status === 200 && r.body?.shop?.isVerified === false);
    r = await req("GET", `/api/shops/${dashOpenShop._id}`);
    check("...and the badge is gone from the shop page", r.body?.shop?.isVerified === false);

    // ============ Admin: locking shops (slice 17.5) ============
    // dashSeller's 4 shops right now: Dash Open (open), Dash Closed (closed by
    // the seller), Dash Third (open), Admin Made (open).
    console.log("\nPATCH /api/admin/shops/:id/lock (close a shop so its seller can't re-open it)");
    const lockUrl = (id) => `/api/admin/shops/${id}/lock`;
    const lockBody = { locked: true, reason: "Prices don't match the shelf" };

    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: dashToken, body: lockBody });
    check("a seller → 403", r.status === 403);
    r = await req("PATCH", lockUrl("banana"), { token: adminToken, body: lockBody });
    check("malformed shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("PATCH", lockUrl(FAKE_ID), { token: adminToken, body: lockBody });
    check("unknown shop → 404", r.status === 404);
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: {} });
    check("no `locked` → 400", r.status === 400 && r.body?.error === "locked must be true or false");
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: true } });
    check("locking without a reason → 400", r.status === 400 && r.body?.error === "A reason is required to lock a shop");
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: true, reason: "   " } });
    check("...a blank reason counts as none → 400", r.status === 400 && r.body?.error === "A reason is required to lock a shop");
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: true, reason: "a".repeat(501) } });
    check("a reason over 500 characters → 400", r.status === 400);
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: false } });
    check("unlocking a shop that isn't locked → 409", r.status === 409 && r.body?.error === "Shop is not locked");

    // A customer puts a Dash Open item in their cart BEFORE the lock.
    await req("DELETE", "/api/cart", { token: customer2Token });
    r = await req("POST", "/api/cart/items", { token: customer2Token, body: { listing: riceListing._id.toString() } });
    check("(setup) a customer has a Dash Open item in their cart", r.status < 300);

    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: lockBody });
    let lockedShop = r.body?.shop;
    check("lock → 200, and the shop is closed", r.status === 200 && lockedShop?.isActive === false);
    check(
      "...the lock records the reason, that it was open, and that it was done by hand",
      lockedShop?.lock?.reason === lockBody.reason && lockedShop.lock.wasActive === true && lockedShop.lock.viaSuspension === false
    );
    check("...and which admin did it (by name, for the admin screen)", lockedShop?.lock?.lockedBy?.name === "Admin");
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: lockBody });
    check("locking it again → 409", r.status === 409 && r.body?.error === "Shop is already locked");

    console.log("\nA locked shop disappears for customers");
    r = await req("GET", `/api/shops/${dashOpenShop._id}`);
    check("its shop page → 404", r.status === 404);
    r = await req("GET", "/api/shops");
    check("it's not in the shop list", r.status === 200 && !r.body.shops.some((s) => s.name === "Dash Open"));
    check("...and no public shop carries lock details", r.body.shops.every((s) => !s.lock));
    r = await req("GET", `/api/shops/${dashOpenShop._id}/products`);
    check("its items → 404", r.status === 404);
    r = await req("GET", `/api/products/${dashP1._id}/listings`);
    check("its price is gone from the comparison", r.status === 200 && !r.body.listings.some((l) => l.shop?.name === "Dash Open"));
    r = await req("GET", "/api/search?q=Dash%20Open&type=shops");
    check("search doesn't find it", r.status === 200 && r.body?.total === 0);
    r = await req("POST", "/api/orders", { token: customer2Token, body: { contactPhone: "0599" } });
    check(
      "checking out a cart with its item → 409, nothing ordered",
      r.status === 409 && r.body?.error === "Dash Open is not accepting orders right now"
    );

    console.log("\nThe seller of a locked shop");
    r = await req("GET", "/api/seller/shops", { token: dashToken });
    const sellerViewOfLocked = r.body?.shops?.find((s) => s.name === "Dash Open");
    check("still sees it in their dashboard, with the reason and date", sellerViewOfLocked?.lock?.reason === lockBody.reason && !!sellerViewOfLocked.lock.lockedAt);
    check("...but not which admin locked it", sellerViewOfLocked?.lock && sellerViewOfLocked.lock.lockedBy === undefined);

    r = await req("PATCH", `/api/shops/${dashOpenShop._id}`, { token: dashToken, body: { isActive: true } });
    check(
      "can't re-open it → 403 with code shop_locked and the reason",
      r.status === 403 && r.body?.code === "shop_locked" && r.body?.error?.includes(lockBody.reason)
    );
    r = await req("PATCH", `/api/shops/${dashOpenShop._id}`, { token: dashToken, body: { phone: "0599111222" } });
    check("...but can still edit its other details", r.status === 200 && r.body?.shop?.phone === "0599111222" && r.body?.shop?.isActive === false);
    r = await req("PATCH", `/api/shops/${dashOpenShop._id}`, { token: dashToken, body: { isActive: false } });
    check("...and sending isActive: false is harmless", r.status === 200 && r.body?.shop?.isActive === false);
    r = await req("GET", `/api/seller/listings?shop=${dashOpenShop._id}`, { token: dashToken });
    check("...and still sees its items", r.status === 200 && r.body?.total === 3);

    r = await req("PATCH", `/api/shops/${dashOpenShop._id}`, { token: adminToken, body: { isActive: true } });
    check("an admin can't open it through PATCH /api/shops/:id either → 409", r.status === 409 && r.body?.error === "This shop is locked. Unlock it first");

    console.log("\nGET /api/admin/listings (items of any shop) + locked filters");
    r = await req("GET", `/api/admin/listings?shop=${dashOpenShop._id}`, { token: adminToken });
    check("an admin sees a LOCKED shop's items (the public page says 404)", r.status === 200 && r.body?.total === 3);
    r = await req("GET", `/api/admin/listings?shop=${dashClosedShop._id}`, { token: adminToken });
    check("...and a CLOSED shop's items", r.status === 200 && r.body?.total === 1 && r.body.listings[0]?.product?.name === "Dash Tea");
    r = await req("GET", "/api/admin/listings", { token: adminToken });
    check("without ?shop: every item in the marketplace", r.status === 200 && r.body?.total === (await Listing.countDocuments()));
    r = await req("GET", `/api/admin/listings?shop=${dashOpenShop._id}&inStock=true&staleDays=1`, { token: adminToken });
    check("the same filters as the seller's list work", r.status === 200 && typeof r.body?.total === "number");
    r = await req("GET", "/api/admin/listings?shop=banana", { token: adminToken });
    check("malformed ?shop → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("GET", "/api/admin/listings", { token: dashToken });
    check("a seller → 403", r.status === 403);

    r = await req("GET", "/api/admin/shops?locked=true", { token: adminToken });
    check("GET /api/admin/shops?locked=true → just the locked one", r.body?.total === 1 && r.body.shops[0]?.name === "Dash Open");
    r = await req("GET", "/api/admin/shops?locked=false", { token: adminToken });
    check("?locked=false → all the others", r.body?.total === (await Shop.countDocuments()) - 1);
    r = await req("GET", "/api/admin/shops?locked=yes", { token: adminToken });
    check("?locked=yes → 400", r.status === 400 && r.body?.error === "locked must be true or false");
    r = await req("GET", `/api/admin/users/${dashSeller._id}`, { token: adminToken });
    check("the admin's user details show the lock on that seller's shop", r.body?.shops?.find((s) => s.name === "Dash Open")?.lock?.reason === lockBody.reason);

    console.log("\nUnlocking puts a shop back the way it was");
    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: false } });
    check("unlock an OPEN-before-lock shop → 200, open again, no lock", r.status === 200 && r.body?.shop?.isActive === true && r.body.shop.lock === null);
    r = await req("GET", `/api/shops/${dashOpenShop._id}`);
    check("...customers see it again", r.status === 200);
    await req("DELETE", "/api/cart", { token: customer2Token });

    await req("PATCH", lockUrl(dashClosedShop._id), { token: adminToken, body: { locked: true, reason: "Checking" } });
    r = await req("PATCH", lockUrl(dashClosedShop._id), { token: adminToken, body: { locked: false } });
    check("unlock a shop the SELLER had closed → it stays closed", r.status === 200 && r.body?.shop?.isActive === false && r.body.shop.lock === null);

    console.log("\nSuspending a seller locks their shops");
    const statusUrl = (id) => `/api/admin/users/${id}/status`;
    const dashShopsNow = async () => {
      const all = await Shop.find({ owner: dashSeller._id });
      return Object.fromEntries(all.map((s) => [s.name, s]));
    };

    // Lock Dash Open BY HAND first, to show suspension leaves that lock alone.
    await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: true, reason: "Locked by hand" } });

    r = await req("PATCH", statusUrl(dashSeller._id), { token: adminToken, body: { status: "suspended", reason: "Unpaid fees" } });
    check("suspend the seller → 200, 3 shops locked (the 4th was locked already)", r.status === 200 && r.body?.shopsLocked === 3 && r.body?.shopsUnlocked === 0);
    let dashShops = await dashShopsNow();
    check("every one of their shops is closed now", Object.values(dashShops).every((s) => s.isActive === false));
    check(
      "the three carry a suspension lock with the fixed reason (not the admin's private one)",
      ["Dash Closed", "Dash Third", "Admin Made"].every(
        (n) => dashShops[n].lock?.viaSuspension === true && dashShops[n].lock.reason === "The owner's account is suspended"
      )
    );
    check("the hand-made lock is untouched", dashShops["Dash Open"].lock?.viaSuspension === false && dashShops["Dash Open"].lock.reason === "Locked by hand");
    check("each remembers whether it was open", dashShops["Dash Third"].lock.wasActive === true && dashShops["Dash Closed"].lock.wasActive === false);
    r = await req("GET", `/api/shops?owner=${dashSeller._id}`);
    check("customers see none of their shops", r.status === 200 && r.body?.shops?.length === 0);

    r = await req("PATCH", statusUrl(dashSeller._id), { token: adminToken, body: { status: "active" } });
    check("switch the seller back on → 3 shops unlocked", r.status === 200 && r.body?.shopsUnlocked === 3 && r.body?.shopsLocked === 0);
    dashShops = await dashShopsNow();
    check("the open ones are open again", dashShops["Dash Third"].isActive === true && dashShops["Admin Made"].isActive === true && !dashShops["Dash Third"].lock);
    check("the one they had closed is still closed", dashShops["Dash Closed"].isActive === false && !dashShops["Dash Closed"].lock);
    check("the hand-locked shop is STILL locked", dashShops["Dash Open"].isActive === false && dashShops["Dash Open"].lock?.reason === "Locked by hand");

    // If an admin unlocks one of the suspension-locked shops while the seller is
    // still suspended, that's the admin's decision: switching the seller back on
    // then leaves it alone.
    r = await req("PATCH", statusUrl(dashSeller._id), { token: adminToken, body: { status: "suspended", reason: "Again" } });
    check("suspend again → 3 locked", r.body?.shopsLocked === 3);
    r = await req("PATCH", lockUrl(dashShops["Dash Third"]._id), { token: adminToken, body: { locked: false } });
    check("an admin unlocks Dash Third during the suspension → open", r.status === 200 && r.body?.shop?.isActive === true);
    r = await req("PATCH", statusUrl(dashSeller._id), { token: adminToken, body: { status: "active" } });
    check("switching the seller back on then unlocks only the other 2", r.body?.shopsUnlocked === 2);
    dashShops = await dashShopsNow();
    check("...and Dash Third is simply still open", dashShops["Dash Third"].isActive === true && !dashShops["Dash Third"].lock);

    r = await req("PATCH", statusUrl(customer2._id), { token: adminToken, body: { status: "suspended", reason: "Spam" } });
    check("suspending a CUSTOMER → both counts are 0", r.status === 200 && r.body?.shopsLocked === 0 && r.body?.shopsUnlocked === 0);
    await req("PATCH", statusUrl(customer2._id), { token: adminToken, body: { status: "active" } });

    r = await req("PATCH", lockUrl(dashOpenShop._id), { token: adminToken, body: { locked: false } });
    check("(cleanup) Dash Open unlocked and open", r.status === 200 && r.body?.shop?.isActive === true);

    // ============ Products: who may edit them (slice 17.6) ============
    console.log("\nPOST /api/products records who added it (and hides it)");
    const otherSellerToken = tokenFor(otherSeller);

    r = await req("POST", "/api/products", {
      token: dashToken,
      body: { name: "Edit Me Bread", nameAr: "خبز للتعديل", category: category._id.toString(), unit: "loaf", createdBy: admin._id.toString() },
    });
    const breadId = r.body?.product?._id;
    check("201, and the creator is the caller (a body `createdBy` is ignored)", r.status === 201 && r.body?.product?.createdBy === dashSeller._id.toString());

    r = await req("GET", `/api/products/${breadId}`);
    check("the public product page doesn't show who created it", r.status === 200 && r.body?.product?.createdBy === undefined);
    r = await req("GET", "/api/products?limit=50");
    check("...nor does the product list", r.status === 200 && r.body.products.every((p) => p.createdBy === undefined));

    r = await req("POST", "/api/products", { token: dashToken, body: { name: "   ", nameAr: "خبز", category: category._id.toString() } });
    check("create now trims: a blank name → 400", r.status === 400 && r.body?.error === "Name is required");
    r = await req("POST", "/api/products", { token: dashToken, body: { name: "a".repeat(101), nameAr: "خبز", category: category._id.toString() } });
    check("...and has length limits (name over 100 → 400)", r.status === 400 && r.body?.error === "Name is too long (max 100 characters)");

    console.log("\nPATCH /api/products/:id (the creator, until it's shared; admins always)");
    const productUrl = (id) => `/api/products/${id}`;

    r = await req("PATCH", productUrl(breadId), { body: { name: "x" } });
    check("no token → 401", r.status === 401);
    r = await req("PATCH", productUrl(breadId), { token: customerToken, body: { name: "x" } });
    check("a customer → 403", r.status === 403);
    r = await req("PATCH", productUrl("banana"), { token: dashToken, body: { name: "x" } });
    check("malformed id → 400", r.status === 400 && r.body?.error === "Invalid product id");
    r = await req("PATCH", productUrl(FAKE_ID), { token: dashToken, body: { name: "x" } });
    check("unknown product → 404", r.status === 404);
    r = await req("PATCH", productUrl(breadId), { token: otherSellerToken, body: { name: "Mine now" } });
    check("a seller who didn't add it → 403", r.status === 403 && r.body?.error === "You can only edit products you added" && r.body?.code === undefined);

    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { name: "Edit Me Bread (fixed)", unit: "500g" } });
    check("the creator fixes a typo → 200", r.status === 200 && r.body?.product?.name === "Edit Me Bread (fixed)" && r.body.product.unit === "500g");
    check("...the reply has the category filled in", r.body?.product?.category?.name === "Grocery");

    r = await req("PATCH", productUrl(breadId), {
      token: dashToken,
      body: { imageUrl: "https://evil.example/x.png", isFeatured: true, createdBy: otherSeller._id.toString() },
    });
    const breadAfter = await Product.findById(breadId).select("+createdBy");
    check(
      "imageUrl, isFeatured and createdBy can't be changed this way",
      r.status === 200 &&
        breadAfter.imageUrl === "/images/products/default.jpg" &&
        breadAfter.isFeatured === false &&
        breadAfter.createdBy.toString() === dashSeller._id.toString()
    );

    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { name: "" } });
    check("the same rules as create: an empty name → 400", r.status === 400 && r.body?.error === "Name is required");
    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { category: "banana" } });
    check("...a malformed category → 400", r.status === 400 && r.body?.error === "Invalid category id");
    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { category: FAKE_ID } });
    check("...an unknown category → 400", r.status === 400 && r.body?.error === "Category not found");

    // The creator sells it in TWO of their own shops: still theirs alone.
    await req("POST", `/api/shops/${dashOpenShop._id}/listings`, { token: dashToken, body: { product: breadId, price: 3 } });
    r = await req("POST", `/api/shops/${dashThirdId}/listings`, { token: dashToken, body: { product: breadId, price: 3 } });
    check("(setup) listed in two of the creator's own shops", r.status === 201);
    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { nameAr: "خبز طازج" } });
    check("selling it in your OWN second shop doesn't make it shared → 200", r.status === 200 && r.body?.product?.nameAr === "خبز طازج");

    // Another seller starts selling it: now it's shared.
    r = await req("POST", `/api/shops/${otherShop._id}/listings`, { token: otherSellerToken, body: { product: breadId, price: 2.5 } });
    const otherBreadListingId = r.body?.listing?._id;
    check("(setup) another seller lists it too", r.status === 201);
    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { name: "Changed for everyone" } });
    check("now the creator can't edit it → 403 product_shared", r.status === 403 && r.body?.code === "product_shared");
    r = await req("PATCH", productUrl(breadId), { token: adminToken, body: { name: "Bread (checked by admin)" } });
    check("...but an admin can → 200", r.status === 200 && r.body?.product?.name === "Bread (checked by admin)");

    // A product made before creators were recorded (no createdBy stored).
    r = await req("PATCH", productUrl(dashP1._id), { token: dashToken, body: { description: "Long grain" } });
    check("a product with no recorded creator: a seller → 403", r.status === 403 && r.body?.error === "You can only edit products you added");
    r = await req("PATCH", productUrl(dashP1._id), { token: adminToken, body: { description: "Long grain" } });
    check("...an admin → 200", r.status === 200 && r.body?.product?.description === "Long grain");

    console.log("\nGET /api/seller/products (products I added, with canEdit)");
    r = await req("POST", "/api/products", {
      token: dashToken,
      body: { name: "Edit Me Jam", nameAr: "مربى", category: category._id.toString() },
    });
    const jamId = r.body?.product?._id;

    r = await req("GET", "/api/seller/products", { token: dashToken });
    const myProducts = r.body?.products || [];
    check("200, paginated, only the 2 products I added, newest first", r.status === 200 && r.body?.total === 2 && myProducts.map((p) => p._id).join() === `${jamId},${breadId}`);
    check("nobody else sells the jam → canEdit true", myProducts[0]?.canEdit === true);
    check("another seller sells the bread → canEdit false", myProducts[1]?.canEdit === false);
    check("the category is filled in", myProducts[0]?.category?.name === "Grocery");

    r = await req("GET", "/api/seller/products", { token: tokenFor(shoplessSeller) });
    check("a seller who added nothing → empty page, 200", r.status === 200 && r.body?.total === 0);
    r = await req("GET", "/api/seller/products", { token: customerToken });
    check("a customer → 403", r.status === 403);

    // The other seller stops selling it: it's the creator's alone again.
    await req("DELETE", `/api/listings/${otherBreadListingId}`, { token: otherSellerToken });
    r = await req("GET", "/api/seller/products", { token: dashToken });
    check("when the other seller stops selling it → canEdit true again", r.body?.products?.find((p) => p._id === breadId)?.canEdit === true);
    r = await req("PATCH", productUrl(breadId), { token: dashToken, body: { name: "Edit Me Bread" } });
    check("...and the creator can edit it again", r.status === 200);

    // ===== The photo script after a rename (slice 17.6) =====
    console.log("\nnpm run seed:product-images keeps a renamed product's photo");
    const runImageSeed = () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [path.join(__dirname, "..", "seed", "productImages.seed.js")],
          // process.env points MONGO_URI at bastah_test, and dotenv never
          // overrides a value that's already set, so the script can't reach Atlas.
          { env: process.env },
          (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })
        );
      });

    const ball = await Product.create({ name: "Football", nameAr: "كرة قدم", category: category._id, createdBy: dashSeller._id });
    const lostPhoto = await Product.create({
      name: "Lost Photo Thing",
      nameAr: "صورة",
      category: category._id,
      imageUrl: "/images/products/no-such-file.webp",
    });

    let seedRun = await runImageSeed();
    check("the script runs → exits OK", seedRun.code === 0);
    check("a product named like a file gets that photo", (await Product.findById(ball._id)).imageUrl === "/images/products/football.webp");
    check("a photo whose file is gone → the placeholder", (await Product.findById(lostPhoto._id)).imageUrl === "/images/products/default.jpg");

    r = await req("PATCH", productUrl(ball._id), { token: dashToken, body: { name: "Football (size 5)" } });
    check("(setup) the creator renames it", r.status === 200 && r.body?.product?.imageUrl === "/images/products/football.webp");

    seedRun = await runImageSeed();
    check("after the rename, the script KEEPS its photo", seedRun.code === 0 && (await Product.findById(ball._id)).imageUrl === "/images/products/football.webp");
    check("...says so in its report", seedRun.stdout.includes("Football (size 5) (keeps football.webp)"));
    check("...and doesn't warn that football.webp matches nothing", !seedRun.stderr.includes("football.webp matches no product"));

    // ============ Admin: hiding products (slice 17.7) ============
    // One product followed through every place a customer could see it.
    console.log("\nPATCH /api/admin/products/:id/active (hide a product)");
    const activeUrl = (id) => `/api/admin/products/${id}/active`;
    const visibleCount = () => Product.countDocuments({ isActive: { $ne: false } });

    r = await req("POST", "/api/products", {
      token: dashToken,
      body: { name: "Hide Me Soap", nameAr: "صابون", category: category._id.toString() },
    });
    const soapId = r.body?.product?._id;
    r = await req("POST", `/api/shops/${dashOpenShop._id}/listings`, { token: dashToken, body: { product: soapId, price: 4 } });
    const soapDashListingId = r.body?.listing?._id;
    await req("POST", `/api/shops/${otherShop._id}/listings`, { token: otherSellerToken, body: { product: soapId, price: 3.5 } });
    await req("PATCH", `/api/products/${soapId}/feature`, { token: adminToken, body: { isFeatured: true } });
    await req("DELETE", "/api/cart", { token: customer2Token });
    r = await req("POST", "/api/cart/items", { token: customer2Token, body: { listing: soapDashListingId } });
    check("(setup) the soap is sold by 2 shops, featured, and in a customer's cart", r.status < 300);
    r = await req("GET", `/api/products/${soapId}`);
    check("(setup) before hiding, customers can see it", r.status === 200 && r.body?.product?.isActive === true);

    r = await req("PATCH", activeUrl(soapId), { token: dashToken, body: { isActive: false } });
    check("a seller → 403 (even the one who added it)", r.status === 403);
    r = await req("PATCH", activeUrl("banana"), { token: adminToken, body: { isActive: false } });
    check("malformed product id → 400", r.status === 400 && r.body?.error === "Invalid product id");
    r = await req("PATCH", activeUrl(FAKE_ID), { token: adminToken, body: { isActive: false } });
    check("unknown product → 404", r.status === 404);
    r = await req("PATCH", activeUrl(soapId), { token: adminToken, body: {} });
    check("no isActive → 400", r.status === 400 && r.body?.error === "isActive must be true or false");

    r = await req("PATCH", activeUrl(soapId), { token: adminToken, body: { isActive: false } });
    check("hide → 200, isActive false", r.status === 200 && r.body?.product?.isActive === false);
    check("...the reply shows who created it (for the admin)", r.body?.product?.createdBy?.name === "Dash Seller");

    console.log("\nA hidden product disappears for customers");
    r = await req("GET", `/api/products/${soapId}`);
    check("its product page → 404", r.status === 404);
    r = await req("GET", `/api/products/${soapId}/listings`);
    check("its price comparison → 404", r.status === 404);
    r = await req("GET", "/api/products?limit=50");
    check("not in the product list, and the total doesn't count it", !r.body.products.some((p) => p._id === soapId) && r.body.total === (await visibleCount()));
    r = await req("GET", "/api/products/search?q=Hide%20Me%20Soap");
    check("product search doesn't find it", r.status === 200 && r.body?.total === 0);
    r = await req("GET", "/api/products/new?limit=50");
    check("not in new arrivals", !r.body.products.some((p) => p._id === soapId) && r.body.total === (await visibleCount()));
    r = await req("GET", "/api/products/featured?limit=50");
    check("not in featured, though it's still flagged featured", !r.body.products.some((p) => p._id === soapId));
    r = await req("GET", "/api/search?q=Hide%20Me%20Soap");
    check("global search doesn't find it", r.status === 200 && r.body?.products?.length === 0 && r.body?.counts?.products === 0);
    r = await req("GET", "/api/home");
    check(
      "not on the Home page",
      r.status === 200 && ![...r.body.featured, ...r.body.newArrivals].some((p) => p._id === soapId)
    );
    r = await req("GET", `/api/shops/${dashOpenShop._id}/products`);
    check(
      "gone from the shop's page, while the shop's other items stay",
      r.status === 200 && r.body.listings.length > 0 && r.body.listings.every((l) => l.product && l.product._id !== soapId)
    );

    r = await req("POST", `/api/shops/${dashThirdId}/listings`, { token: dashToken, body: { product: soapId, price: 4 } });
    check("a shop can't start selling it → 400", r.status === 400 && r.body?.error === "This product has been hidden by an admin");
    r = await req("POST", `/api/shops/${dashThirdId}/listings`, { token: adminToken, body: { product: soapId, price: 4 } });
    check("...not even through an admin", r.status === 400);

    r = await req("GET", "/api/cart", { token: customer2Token });
    check("in a cart it stays, marked as hidden", r.body?.cart?.items?.[0]?.listing?.product?.isActive === false);
    r = await req("POST", "/api/orders", { token: customer2Token, body: { contactPhone: "0599" } });
    check(
      "checkout → 409, nothing ordered",
      r.status === 409 && r.body?.error === "Hide Me Soap is no longer available. Remove it and try again."
    );
    check("...code item_unavailable (same fix as a deleted listing: remove the line)", r.body?.code === "item_unavailable");

    r = await req("GET", `/api/seller/listings?shop=${dashOpenShop._id}`, { token: dashToken });
    check("the seller still sees their item, marked hidden", r.body?.listings?.find((l) => l.product?._id === soapId)?.product?.isActive === false);
    r = await req("GET", "/api/seller/products", { token: dashToken });
    check("...and in 'products I added'", r.body?.products?.find((p) => p._id === soapId)?.isActive === false);

    console.log("\nGET /api/admin/products (the whole catalog)");
    r = await req("GET", "/api/admin/products", { token: dashToken });
    check("a seller → 403", r.status === 403);

    r = await req("GET", "/api/admin/products", { token: adminToken });
    const newestProduct = r.body?.products?.[0];
    check("every product, hidden ones too, newest first", r.status === 200 && r.body?.total === (await Product.countDocuments()) && newestProduct?._id === soapId);
    check("each shows its creator (name, email, role)", newestProduct?.createdBy?.email === "dash-seller@test.com" && newestProduct.createdBy.role === "seller");
    check("...and how many shops sell it", newestProduct?.shopCount === 2);
    check("...and its category", newestProduct?.category?.name === "Grocery");

    r = await req("GET", "/api/admin/products?q=Dash%20Rice", { token: adminToken });
    check("an old product: creator unknown (null), sold by 2 shops", r.body?.total === 1 && r.body.products[0].createdBy === null && r.body.products[0].shopCount === 2);
    r = await req("GET", "/api/admin/products?q=Edit%20Me%20Jam", { token: adminToken });
    check("a product nobody sells → shopCount 0", r.body?.products?.[0]?.shopCount === 0);

    r = await req("GET", "/api/admin/products?isActive=false", { token: adminToken });
    check("?isActive=false → only the hidden one", r.body?.total === 1 && r.body.products[0]?._id === soapId);
    r = await req("GET", "/api/admin/products?isActive=true", { token: adminToken });
    check("?isActive=true → every visible one (old ones with nothing stored too)", r.body?.total === (await visibleCount()));
    r = await req("GET", `/api/admin/products?createdBy=${dashSeller._id}`, { token: adminToken });
    check("?createdBy= → what one person added", r.body?.total === (await Product.countDocuments({ createdBy: dashSeller._id })) && r.body.total >= 4);
    r = await req("GET", `/api/admin/products?category=${category._id}&q=soap`, { token: adminToken });
    check("?category= and ?q= combine", r.body?.total === 1);

    r = await req("GET", "/api/admin/products?isActive=no", { token: adminToken });
    check("?isActive=no → 400", r.status === 400 && r.body?.error === "isActive must be true or false");
    r = await req("GET", "/api/admin/products?category=banana", { token: adminToken });
    check("?category=banana → 400", r.status === 400 && r.body?.error === "Invalid category id");
    r = await req("GET", "/api/admin/products?createdBy=banana", { token: adminToken });
    check("?createdBy=banana → 400", r.status === 400 && r.body?.error === "Invalid user id");

    console.log("\nShowing a hidden product again");
    r = await req("PATCH", activeUrl(soapId), { token: adminToken, body: { isActive: true } });
    check("show → 200, isActive true", r.status === 200 && r.body?.product?.isActive === true);
    r = await req("PATCH", activeUrl(soapId), { token: adminToken, body: { isActive: true } });
    check("sending the same value again is fine → 200", r.status === 200);
    r = await req("GET", `/api/products/${soapId}/listings`);
    check("its price comparison is back, with both shops", r.status === 200 && r.body?.listings?.length === 2);
    r = await req("GET", "/api/products/featured?limit=50");
    check("...and it's featured again (the flag was kept)", r.body.products.some((p) => p._id === soapId));
    await req("DELETE", "/api/cart", { token: customer2Token });

    // ============ Admin: categories and areas (slice 17.8) ============
    console.log("\n/api/admin/categories (add, rename, hide)");
    const catsUrl = "/api/admin/categories";

    r = await req("GET", catsUrl, { token: dashToken });
    check("a seller → 403", r.status === 403);

    r = await req("GET", catsUrl, { token: adminToken });
    const adminCats = r.body?.categories || [];
    check("every category, hidden ones too", r.status === 200 && adminCats.length === (await Category.countDocuments()) && adminCats.some((c) => c.name === "Zqcat Hidden" && c.isActive === false));
    check("A→Z by name", adminCats.map((c) => c.name).join("|") === [...adminCats.map((c) => c.name)].sort().join("|"));
    check(
      "each shows how many products are in it",
      adminCats.find((c) => c.name === "Grocery")?.productCount === (await Product.countDocuments({ category: category._id }))
    );

    r = await req("POST", catsUrl, { token: adminToken, body: { name: "Baby Care", nameAr: "العناية بالطفل", icon: "baby", slug: "hack" } });
    const babyCatId = r.body?.category?._id;
    check("add → 201, the slug is made from the name (a body slug is ignored)", r.status === 201 && r.body?.category?.slug === "baby-care" && r.body.category.isActive === true);
    r = await req("GET", "/api/categories");
    check("...and it's in the public menu at once", r.body?.categories?.some((c) => c._id === babyCatId));

    r = await req("POST", catsUrl, { token: adminToken, body: { name: "baby care!", nameAr: "x" } });
    check("a name with the same slug → 409", r.status === 409 && r.body?.error === "That name is already used by another category");
    r = await req("POST", catsUrl, { token: adminToken, body: { name: "!!!", nameAr: "x" } });
    check("a name with no English letter or number → 400", r.status === 400 && r.body?.error === "The name needs at least one English letter or number");
    r = await req("POST", catsUrl, { token: adminToken, body: { nameAr: "x" } });
    check("no name → 400", r.status === 400 && r.body?.error === "Name is required");
    r = await req("POST", catsUrl, { token: adminToken, body: { name: "Toys" } });
    check("no Arabic name → 400", r.status === 400 && r.body?.error === "Arabic name is required");

    r = await req("PATCH", `${catsUrl}/${babyCatId}`, { token: adminToken, body: { name: "Baby & Kids Care", slug: "changed" } });
    check("rename → 200, and the slug stays the same", r.status === 200 && r.body?.category?.name === "Baby & Kids Care" && r.body.category.slug === "baby-care");
    r = await req("PATCH", `${catsUrl}/banana`, { token: adminToken, body: { name: "x" } });
    check("malformed id → 400", r.status === 400 && r.body?.error === "Invalid category id");
    r = await req("PATCH", `${catsUrl}/${FAKE_ID}`, { token: adminToken, body: { name: "x" } });
    check("unknown id → 404", r.status === 404 && r.body?.error === "Category not found");
    r = await req("PATCH", `${catsUrl}/${babyCatId}`, { token: adminToken, body: { isActive: "no" } });
    check("isActive must be a real true/false → 400", r.status === 400);

    // Things that already use it, before it's hidden.
    r = await req("PATCH", `/api/shops/${dashThirdId}`, { token: dashToken, body: { category: babyCatId } });
    check("(setup) a shop in the new category", r.status === 200);
    r = await req("POST", "/api/products", { token: dashToken, body: { name: "Baby Wipes", nameAr: "مناديل", category: babyCatId } });
    const wipesId = r.body?.product?._id;
    check("(setup) a product in it", r.status === 201);

    r = await req("PATCH", `${catsUrl}/${babyCatId}`, { token: adminToken, body: { isActive: false } });
    check("hide → 200, isActive false", r.status === 200 && r.body?.category?.isActive === false);
    r = await req("GET", "/api/categories");
    check("gone from the public menu", !r.body?.categories?.some((c) => c._id === babyCatId));
    r = await req("GET", `/api/categories/${babyCatId}`);
    check("its public page → 404", r.status === 404);
    r = await req("POST", "/api/products", { token: dashToken, body: { name: "Baby Bottle", nameAr: "رضاعة", category: babyCatId } });
    check("a NEW product can't pick it → 400", r.status === 400 && r.body?.error === "This category is no longer available");
    r = await req("POST", "/api/shops", { token: dashToken, body: { name: "Baby Shop", phone: "13", category: babyCatId } });
    check("...nor a new shop", r.status === 400 && r.body?.error === "This category is no longer available");
    r = await req("PATCH", `/api/shops/${dashOpenShop._id}`, { token: dashToken, body: { category: babyCatId } });
    check("...nor an existing shop switching INTO it", r.status === 400);
    r = await req("PATCH", `/api/shops/${dashThirdId}`, { token: dashToken, body: { category: babyCatId, phone: "14" } });
    check("a shop already in it can keep it (a form that sends every field still works)", r.status === 200 && r.body?.shop?.phone === "14");
    r = await req("PATCH", `/api/products/${wipesId}`, { token: dashToken, body: { category: babyCatId, unit: "pack" } });
    check("...and so can a product already in it", r.status === 200 && r.body?.product?.unit === "pack");
    r = await req("GET", `/api/products/${wipesId}`);
    check("products in a hidden category stay visible", r.status === 200);

    r = await req("PATCH", `${catsUrl}/${babyCatId}`, { token: adminToken, body: { isActive: true } });
    check("show again → 200", r.status === 200 && r.body?.category?.isActive === true);
    r = await req("GET", "/api/categories");
    check("...back in the public menu", r.body?.categories?.some((c) => c._id === babyCatId));

    console.log("\nnpm run seed:categories no longer undoes an admin's changes");
    const runCategorySeed = () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          [path.join(__dirname, "..", "seed", "categories.seed.js")],
          { env: process.env }, // MONGO_URI = bastah_test, as for the image script
          (err, stdout) => resolve({ code: err ? err.code : 0, stdout })
        );
      });
    let catSeed = await runCategorySeed();
    check("the seed runs → exits OK, adds its categories", catSeed.code === 0 && !!(await Category.findOne({ slug: "men" })));
    const menCat = await Category.findOne({ slug: "men" });
    await req("PATCH", `${catsUrl}/${menCat._id}`, { token: adminToken, body: { name: "Men's Fashion", isActive: false } });
    const catCountBefore = await Category.countDocuments();
    catSeed = await runCategorySeed();
    const menAfter = await Category.findById(menCat._id);
    check("running it again keeps the admin's rename and hide", catSeed.code === 0 && menAfter.name === "Men's Fashion" && menAfter.isActive === false);
    check("...and adds no duplicates", (await Category.countDocuments()) === catCountBefore);

    console.log("\n/api/admin/areas (add, rename, hide)");
    const areasUrl = "/api/admin/areas";

    r = await req("GET", areasUrl, { token: customerToken });
    check("a customer → 403", r.status === 403);
    r = await req("GET", areasUrl, { token: adminToken });
    check(
      "every area, each with how many shops deliver there",
      r.status === 200 &&
        r.body?.areas?.length === (await Area.countDocuments()) &&
        r.body.areas.find((a) => a.slug === "khan-younis")?.shopCount === (await Shop.countDocuments({ "deliveryZones.area": khanYounis._id }))
    );

    r = await req("POST", areasUrl, { token: adminToken, body: { name: "Beach Camp", nameAr: "مخيم الشاطئ" } });
    const beachId = r.body?.area?._id;
    check("add → 201 with slug beach-camp", r.status === 201 && r.body?.area?.slug === "beach-camp");
    r = await req("POST", areasUrl, { token: adminToken, body: { name: "Beach  Camp", nameAr: "x" } });
    check("the same slug again → 409", r.status === 409 && r.body?.error === "That name is already used by another area");
    r = await req("GET", "/api/areas");
    check("...it's in the public area list at once", r.body?.areas?.some((a) => a._id === beachId));

    r = await req("PATCH", `/api/shops/${dashOpenShop._id}/delivery-zones`, {
      token: dashToken,
      body: { zones: [{ area: dashArea._id.toString(), fee: 5 }, { area: beachId, fee: 3 }] },
    });
    check("(setup) a shop delivers there", r.status === 200 && r.body?.shop?.deliveryZones?.length === 2);

    r = await req("PATCH", `${areasUrl}/${beachId}`, { token: adminToken, body: { name: "Al-Shati Camp", isActive: false } });
    check("rename + hide → 200, slug unchanged", r.status === 200 && r.body?.area?.name === "Al-Shati Camp" && r.body.area.slug === "beach-camp" && r.body.area.isActive === false);
    r = await req("GET", "/api/areas");
    check("gone from the public area list", !r.body?.areas?.some((a) => a._id === beachId));

    r = await req("PATCH", `/api/shops/${dashOpenShop._id}/delivery-zones`, {
      token: dashToken,
      body: { zones: [{ area: dashArea._id.toString(), fee: 6 }, { area: beachId, fee: 3 }] },
    });
    check("a shop that already delivers there can keep the zone while changing others", r.status === 200 && r.body?.shop?.deliveryZones?.find((z) => z.area?._id === dashArea._id.toString())?.fee === 6);
    r = await req("PATCH", `/api/shops/${dashThirdId}/delivery-zones`, {
      token: dashToken,
      body: { zones: [{ area: beachId, fee: 2 }] },
    });
    check("but no shop can ADD it → 400", r.status === 400 && r.body?.error === "Al-Shati Camp is no longer a delivery area");
    r = await req("PATCH", `/api/shops/${dashThirdId}/delivery-zones`, {
      token: dashToken,
      body: { zones: [{ area: FAKE_ID, fee: 2 }] },
    });
    check("(an unknown area is still 400 Area not found)", r.status === 400 && r.body?.error === "Area not found");

    await req("DELETE", "/api/cart", { token: customer2Token });
    await req("POST", "/api/cart/items", { token: customer2Token, body: { listing: riceListing._id.toString() } });
    r = await req("POST", "/api/orders", {
      token: customer2Token,
      body: { contactPhone: "0599", deliveryMethod: "delivery", address: { area: beachId, details: "Near the mosque" } },
    });
    check("checkout with delivery to a hidden area → 400, nothing ordered", r.status === 400 && r.body?.error === "Area not found");
    await req("DELETE", "/api/cart", { token: customer2Token });

    r = await req("PATCH", `${areasUrl}/${beachId}`, { token: adminToken, body: { isActive: true } });
    check("show again → 200", r.status === 200 && r.body?.area?.isActive === true);
    r = await req("PATCH", `${areasUrl}/${beachId}`, { token: adminToken, body: { icon: "x" } });
    check("areas have no icon: it's simply ignored", r.status === 200 && r.body?.area?.icon === undefined);

    // ============ Admin: every review + the site numbers (slice 17.9) ============
    console.log("\nGET /api/admin/reviews (every review in the marketplace)");
    const reviewsUrl = "/api/admin/reviews";

    const adminReviewPasses = [
      await completedOrderFor(customer._id, statsShopA._id),
      await completedOrderFor(customer2._id, statsShopA._id),
    ];
    r = await req("POST", `/api/shops/${statsShopA._id}/reviews`, {
      token: customerToken,
      body: { rating: 2, comment: "Prices were wrong ZZFLAG" },
    });
    const badReviewId = r.body?.review?._id;
    check("(setup) a 2-star review…", r.status === 201);
    r = await req("POST", `/api/shops/${statsShopA._id}/reviews`, {
      token: customer2Token,
      body: { rating: 5, comment: "Great service" },
    });
    check("(setup) …and a 5-star one, on the same shop", r.status === 201);
    await dropOrders(...adminReviewPasses);

    r = await req("GET", reviewsUrl, { token: dashToken });
    check("a seller → 403", r.status === 403);

    r = await req("GET", reviewsUrl, { token: adminToken });
    const newestReview = r.body?.reviews?.[0];
    check("every review, paginated", r.status === 200 && r.body?.page === 1 && r.body?.total === (await Review.countDocuments()));
    check("newest first", newestReview?.comment === "Great service");
    check(
      "the author's name AND email (the public list shows the name only), never the password",
      newestReview?.author?.name === "Second Customer" && newestReview.author.email === "customer2@test.com" && newestReview.author.passwordHash === undefined
    );
    check("...and the shop's name", newestReview?.shop?.name === "Stats A");

    r = await req("GET", `${reviewsUrl}?shop=${statsShopA._id}`, { token: adminToken });
    check("?shop= → that shop's 2 reviews", r.body?.total === 2);
    r = await req("GET", `${reviewsUrl}?rating=2`, { token: adminToken });
    check("?rating=2 → only 2-star reviews", r.body?.total === (await Review.countDocuments({ rating: 2 })) && r.body.reviews.every((rv) => rv.rating === 2));
    r = await req("GET", `${reviewsUrl}?q=zzflag`, { token: adminToken });
    check("?q= searches the comment, ignoring capitals", r.body?.total === 1 && r.body.reviews[0]._id === badReviewId);
    r = await req("GET", `${reviewsUrl}?q=(`, { token: adminToken });
    check("?q=( is searched literally, not a 500", r.status === 200);
    r = await req("GET", `${reviewsUrl}?rating=6`, { token: adminToken });
    check("?rating=6 → 400", r.status === 400 && r.body?.error === "rating must be a whole number from 1 to 5");
    r = await req("GET", `${reviewsUrl}?rating=4.5`, { token: adminToken });
    check("?rating=4.5 → 400", r.status === 400);
    r = await req("GET", `${reviewsUrl}?shop=banana`, { token: adminToken });
    check("?shop=banana → 400", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("DELETE", `/api/reviews/${badReviewId}`, { token: adminToken });
    const ratedShop = await Shop.findById(statsShopA._id);
    check(
      "an admin removes one with the existing DELETE /api/reviews/:id, and the rating follows",
      r.status === 200 && ratedShop.ratingCount === 1 && ratedShop.ratingAvg === 5
    );

    console.log("\nGET /api/admin/stats (the number cards for the whole site)");
    // One locked shop and one hidden product, so those counts aren't just 0 = 0.
    await req("PATCH", `/api/admin/shops/${dashClosedShop._id}/lock`, { token: adminToken, body: { locked: true, reason: "Stats check" } });
    await req("PATCH", `/api/admin/products/${jamId}/active`, { token: adminToken, body: { isActive: false } });

    r = await req("GET", "/api/admin/stats", { token: dashToken });
    check("a seller → 403", r.status === 403);
    r = await req("GET", "/api/admin/stats", { token: adminToken });
    const site = r.body || {};
    check("200 with users, shops, products, reviews, orders, completedValue, topProducts, listings", r.status === 200 && ["users", "shops", "products", "reviews", "orders", "completedValue", "topProducts", "listings"].every((k) => k in site));

    const [nCustomers, nSellers, nAdmins, nSuspended] = await Promise.all([
      User.countDocuments({ role: "customer" }),
      User.countDocuments({ role: "seller" }),
      User.countDocuments({ role: "admin" }),
      User.countDocuments({ status: "suspended" }),
    ]);
    check(
      "users: per role, suspended, and the total",
      site.users?.customers === nCustomers && site.users.sellers === nSellers && site.users.admins === nAdmins &&
        site.users.suspended === nSuspended && site.users.total === nCustomers + nSellers + nAdmins
    );

    const nShops = await Shop.countDocuments();
    const nOpen = await Shop.countDocuments({ isActive: true });
    check(
      "shops: total, open, closed (= total − open), locked, verified",
      site.shops?.total === nShops && site.shops.open === nOpen && site.shops.closed === nShops - nOpen &&
        site.shops.locked === 1 && site.shops.verified === (await Shop.countDocuments({ isVerified: true }))
    );
    check("products: total and hidden", site.products?.total === (await Product.countDocuments()) && site.products.hidden === 1);
    check("reviews: total", site.reviews?.total === (await Review.countDocuments()));

    const byStatusOk = await Promise.all(
      Object.entries(site.orders?.byStatus || {}).map(async ([status, n]) => n === (await Order.countDocuments({ status })))
    );
    check("orders per status cover the WHOLE site", byStatusOk.length === 6 && byStatusOk.every(Boolean));
    check("orders placed today, all shops", site.orders?.today === (await Order.countDocuments({ createdAt: { $gte: startOfGazaDay(0) } })));

    const completedToday = await Order.find({ status: "completed", updatedAt: { $gte: startOfGazaDay(0) } });
    const expectedValueToday = Math.round(completedToday.reduce((sum, o) => sum + o.total, 0) * 100) / 100;
    check("value completed today, all shops (other sellers' ₪999 included)", site.completedValue?.today === expectedValueToday && expectedValueToday >= 999);
    check(
      "top products: at most 5, most sold first",
      site.topProducts.length <= 5 && site.topProducts.every((p, i, all) => i === 0 || all[i - 1].quantity >= p.quantity)
    );

    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS);
    check(
      "items: total, out of stock, old prices (3 days), across every shop",
      site.listings?.total === (await Listing.countDocuments()) &&
        site.listings.outOfStock === (await Listing.countDocuments({ inStock: false })) &&
        site.listings.stale === (await Listing.countDocuments({ $or: [{ priceConfirmedAt: null }, { priceConfirmedAt: { $lt: threeDaysAgo } }] })) &&
        site.listings.staleDays === 3
    );

    // Put things back.
    await req("PATCH", `/api/admin/shops/${dashClosedShop._id}/lock`, { token: adminToken, body: { locked: false } });
    await req("PATCH", `/api/admin/products/${jamId}/active`, { token: adminToken, body: { isActive: true } });

    // ============ Notifications: inbox + order updates (Step 15.1) ============
    // Fresh people, shops and products, so earlier sections (which also place
    // and move orders, and so also create notifications) can't change the counts.
    const nSellerA = await User.create({ name: "Notif Seller A", email: "nsellera@test.com", passwordHash: "x", role: "seller" });
    const nSellerB = await User.create({ name: "Notif Seller B", email: "nsellerb@test.com", passwordHash: "x", role: "seller" });
    const nCustomer = await User.create({ name: "Notif Customer", email: "ncustomer@test.com", passwordHash: "x", role: "customer" });
    const nStranger = await User.create({ name: "Notif Stranger", email: "nstranger@test.com", passwordHash: "x", role: "customer" });
    const nSellerAToken = tokenFor(nSellerA);
    const nSellerBToken = tokenFor(nSellerB);
    const nCustomerToken = tokenFor(nCustomer);
    const nStrangerToken = tokenFor(nStranger);

    const nShopA = await Shop.create({ owner: nSellerA._id, name: "Notif Shop A", phone: "51" });
    const nShopB = await Shop.create({ owner: nSellerB._id, name: "Notif Shop B", phone: "52" });
    const nRice = await Product.create({ name: "Notif Rice", nameAr: "أرز", category: category._id, unit: "kg" });
    const nOil = await Product.create({ name: "Notif Oil", nameAr: "زيت", category: category._id, unit: "L" });
    const nListingA = await Listing.create({ shop: nShopA._id, product: nRice._id, price: 12.5 });
    const nListingB = await Listing.create({ shop: nShopB._id, product: nOil._id, price: 20 });

    const inbox = (token, query = "") => req("GET", "/api/notifications" + query, { token });
    const unreadCount = async (token) => (await req("GET", "/api/notifications/unread-count", { token })).body?.count;
    const setStatus = (token, orderId, body) => req("PATCH", `/api/orders/${orderId}/status`, { token, body });

    console.log("\nGET /api/notifications (an empty inbox)");

    r = await inbox(nCustomerToken);
    check("empty inbox → 200, no notifications, total 0", r.status === 200 && Array.isArray(r.body?.notifications) && r.body.notifications.length === 0 && r.body?.total === 0);
    check("...with the usual page + limit", r.body?.page === 1 && r.body?.limit === 20);

    r = await inbox(adminToken);
    check("an admin has an inbox too → 200", r.status === 200 && r.body?.total === 0);

    console.log("\nCheckout tells each shop's owner (order_placed)");

    await req("POST", "/api/cart/items", { token: nCustomerToken, body: { listing: nListingA.id, quantity: 2 } });
    await req("POST", "/api/cart/items", { token: nCustomerToken, body: { listing: nListingB.id, quantity: 1 } });
    r = await req("POST", "/api/orders", { token: nCustomerToken, body: { contactPhone: "0599000111" } });
    check("checkout across two shops → 201 with 2 orders", r.status === 201 && r.body?.orders?.length === 2);
    const nOrderA = r.body?.orders?.find((o) => o.shop?.name === "Notif Shop A");
    const nOrderB = r.body?.orders?.find((o) => o.shop?.name === "Notif Shop B");

    r = await inbox(nSellerAToken);
    const placedA = r.body?.notifications?.[0];
    check("seller A gets exactly one notification", r.body?.total === 1);
    check("...event order_placed, type order, unread", placedA?.event === "order_placed" && placedA?.type === "order" && placedA?.readAt === null);
    check("...linking the order and the shop", placedA?.link?.order === nOrderA?._id && placedA?.link?.shop === String(nShopA._id));
    check("...English text names the shop, the total and pickup", placedA?.title === "New order" && placedA?.body === "Notif Shop A: 1 item, total ₪25.00 (pickup).");
    check("...and the Arabic text too", placedA?.titleAr === "طلب جديد" && placedA?.bodyAr?.includes("Notif Shop A") && placedA?.bodyAr?.includes("₪25.00"));

    r = await inbox(nSellerBToken);
    check("seller B gets their own order_placed, for their own order", r.body?.total === 1 && r.body.notifications[0].link?.order === nOrderB?._id);

    r = await inbox(nCustomerToken);
    check("the customer who checked out isn't told about their own action", r.body?.total === 0);

    console.log("\nStatus changes tell the other side of the order");

    r = await setStatus(nSellerAToken, nOrderA?._id, { status: "accepted" });
    check("seller A accepts → 200", r.status === 200);
    r = await inbox(nCustomerToken);
    check("customer gets order_accepted", r.body?.total === 1 && r.body.notifications[0].event === "order_accepted");
    check("...saying which shop accepted it", r.body?.notifications?.[0]?.body === "Notif Shop A accepted your order.");
    check("seller A (who acted) gets nothing new", (await inbox(nSellerAToken)).body?.total === 1);

    // Refused moves create nothing.
    r = await setStatus(nCustomerToken, nOrderA?._id, { status: "cancelled" });
    check("customer can't cancel an accepted order → 403", r.status === 403);
    r = await setStatus(nStrangerToken, nOrderA?._id, { status: "ready" });
    check("a stranger → 403", r.status === 403);
    r = await setStatus(nSellerAToken, nOrderA?._id, { status: "delivering" });
    check("delivering on a pickup order → 409", r.status === 409);
    check("...none of those refused moves told anyone", (await inbox(nSellerAToken)).body?.total === 1 && (await inbox(nCustomerToken)).body?.total === 1);

    r = await setStatus(nSellerAToken, nOrderA?._id, { status: "ready" });
    r = await inbox(nCustomerToken);
    check("ready on a pickup order → 'ready for pickup'", r.body?.notifications?.[0]?.event === "order_ready" && r.body.notifications[0].body === "Your order from Notif Shop A is ready for pickup.");

    r = await setStatus(nCustomerToken, nOrderB?._id, { status: "cancelled", cancelReason: "changed my mind" });
    check("customer cancels their pending order B → 200", r.status === 200);
    r = await inbox(nSellerBToken);
    const cancelledB = r.body?.notifications?.[0];
    check("seller B gets order_cancelled", r.body?.total === 2 && cancelledB?.event === "order_cancelled");
    check("...with the customer's reason, in both languages", cancelledB?.body?.includes("Reason: changed my mind") && cancelledB?.bodyAr?.includes("السبب: changed my mind"));
    check("the customer who cancelled gets nothing new", (await inbox(nCustomerToken)).body?.total === 2);

    r = await setStatus(adminToken, nOrderA?._id, { status: "completed" });
    check("an admin completes order A → 200", r.status === 200);
    r = await inbox(nCustomerToken);
    check("the customer is told (order_completed)", r.body?.total === 3 && r.body.notifications[0].event === "order_completed");
    r = await inbox(nSellerAToken);
    check("the seller is told too, that an admin did it", r.body?.total === 2 && r.body.notifications[0].event === "order_completed" && r.body.notifications[0].body.startsWith("An admin marked an order at Notif Shop A"));
    check("the admin gets nothing", (await inbox(adminToken)).body?.total === 0);

    r = await setStatus(adminToken, nOrderA?._id, { status: "accepted" });
    check("a completed order can't move → 409, and nobody is told", r.status === 409 && (await inbox(nCustomerToken)).body?.total === 3);

    console.log("\nGET /api/notifications (filters and pages)");

    r = await inbox(nCustomerToken);
    check("newest first", r.body?.notifications?.map((n) => n.event).join(",") === "order_completed,order_ready,order_accepted");
    check("only my own notifications", r.body?.notifications?.every((n) => n.recipient === String(nCustomer._id)));

    r = await inbox(nCustomerToken, "?type=order");
    check("?type=order → all 3", r.status === 200 && r.body?.total === 3);
    r = await inbox(nCustomerToken, "?type=alert");
    check("?type=alert (a real tab, empty for now) → 200, total 0", r.status === 200 && r.body?.total === 0);
    r = await inbox(nCustomerToken, "?type=bogus");
    check("?type=bogus → 400 Invalid type", r.status === 400 && r.body?.error === "Invalid type");

    r = await inbox(nCustomerToken, "?unread=true");
    check("?unread=true → all 3 are unread", r.body?.total === 3);
    r = await inbox(nCustomerToken, "?unread=maybe");
    check("?unread=maybe → 400", r.status === 400 && r.body?.error === "unread must be true or false");

    const page1 = await inbox(nCustomerToken, "?limit=2");
    const page2 = await inbox(nCustomerToken, "?limit=2&page=2");
    check("?limit=2 → 2 of 3", page1.body?.notifications?.length === 2 && page1.body?.total === 3);
    check("page 2 → the last one, no repeats", page2.body?.notifications?.length === 1 && !page1.body?.notifications?.some((n) => n._id === page2.body.notifications[0]._id));

    console.log("\nGET /api/notifications/unread-count");
    r = await req("GET", "/api/notifications/unread-count", { token: nCustomerToken });
    check("→ 200 { count: 3 }", r.status === 200 && r.body?.count === 3);

    console.log("\nPATCH /api/notifications/:id/read");
    const newestId = (await inbox(nCustomerToken)).body?.notifications?.[0]?._id;

    r = await req("PATCH", `/api/notifications/${newestId}/read`, { token: nCustomerToken });
    const firstReadAt = r.body?.notification?.readAt;
    check("mark one read → 200 with readAt set", r.status === 200 && !!firstReadAt);
    check("...unread count drops to 2", (await unreadCount(nCustomerToken)) === 2);
    check("...?unread=true → 2, ?unread=false → 1", (await inbox(nCustomerToken, "?unread=true")).body?.total === 2 && (await inbox(nCustomerToken, "?unread=false")).body?.total === 1);
    check("...it's still in the inbox (reading doesn't delete)", (await inbox(nCustomerToken)).body?.total === 3);

    r = await req("PATCH", `/api/notifications/${newestId}/read`, { token: nCustomerToken });
    check("marking it again → 200, the original readAt is kept", r.status === 200 && r.body?.notification?.readAt === firstReadAt);

    const sellerANotifId = (await inbox(nSellerAToken)).body?.notifications?.[0]?._id;
    r = await req("PATCH", `/api/notifications/${sellerANotifId}/read`, { token: nCustomerToken });
    check("someone else's notification → 404 (not 403)", r.status === 404 && r.body?.error === "Notification not found");
    check("...and it stays unread for its owner", (await unreadCount(nSellerAToken)) === 2);
    r = await req("PATCH", "/api/notifications/abc/read", { token: nCustomerToken });
    check("a malformed id → 400", r.status === 400 && r.body?.error === "Invalid notification id");
    r = await req("PATCH", `/api/notifications/${FAKE_ID}/read`, { token: nCustomerToken });
    check("an unknown id → 404", r.status === 404);

    console.log("\nPATCH /api/notifications/read-all");
    r = await req("PATCH", "/api/notifications/read-all", { token: nCustomerToken });
    check("→ 200 { updated: 2 }", r.status === 200 && r.body?.updated === 2);
    check("...unread count is 0", (await unreadCount(nCustomerToken)) === 0);
    r = await req("PATCH", "/api/notifications/read-all", { token: nCustomerToken });
    check("again → { updated: 0 }", r.status === 200 && r.body?.updated === 0);
    check("another user's notifications are untouched", (await unreadCount(nSellerAToken)) === 2);

    console.log("\nDELETE /api/notifications/:id");
    r = await req("DELETE", `/api/notifications/${newestId}`, { token: nCustomerToken });
    check("delete one of mine → 200", r.status === 200 && r.body?.message === "Notification deleted");
    check("...it's gone from my inbox", (await inbox(nCustomerToken)).body?.total === 2);
    r = await req("DELETE", `/api/notifications/${newestId}`, { token: nCustomerToken });
    check("deleting it again → 404", r.status === 404);
    r = await req("DELETE", `/api/notifications/${sellerANotifId}`, { token: nCustomerToken });
    check("deleting someone else's → 404, and they still have it", r.status === 404 && (await inbox(nSellerAToken)).body?.total === 2);
    r = await req("DELETE", "/api/notifications/abc", { token: nCustomerToken });
    check("a malformed id → 400", r.status === 400);

    console.log("\nDELETE /api/notifications (delete all)");
    r = await req("DELETE", "/api/notifications", { token: nSellerAToken });
    check("→ 200 { deleted: 2 }", r.status === 200 && r.body?.deleted === 2);
    check("...my inbox is empty and my unread count is 0", (await inbox(nSellerAToken)).body?.total === 0 && (await unreadCount(nSellerAToken)) === 0);
    check("...other inboxes are untouched", (await inbox(nSellerBToken)).body?.total === 2 && (await inbox(nCustomerToken)).body?.total === 2);
    r = await req("DELETE", "/api/notifications", { token: nSellerAToken });
    check("an already-empty inbox → 200 { deleted: 0 }", r.status === 200 && r.body?.deleted === 0);

    console.log("\n/api/notifications needs a login");
    const noToken = await Promise.all([
      req("GET", "/api/notifications"),
      req("GET", "/api/notifications/unread-count"),
      req("PATCH", "/api/notifications/read-all"),
      req("PATCH", `/api/notifications/${FAKE_ID}/read`),
      req("DELETE", `/api/notifications/${FAKE_ID}`),
      req("DELETE", "/api/notifications"),
    ]);
    check("no token → 401 on all six routes", noToken.every((x) => x.status === 401));

    console.log("\nnotify() never throws");
    const { notify } = require("../utils/notify");
    const goodMessage = { title: "t", titleAr: "t", body: "b", bodyAr: "b" };
    let sent = await notify({ recipients: [nStranger._id], event: "not_a_real_event", message: goodMessage });
    check("an unknown event → resolves to 0, no crash", sent === 0);
    sent = await notify({ recipients: [nStranger._id], event: "order_accepted", message: { title: "only a title" } });
    check("missing text → resolves to 0, no crash", sent === 0);
    sent = await notify({ recipients: [nStranger._id, String(nStranger._id)], event: "order_accepted", message: goodMessage });
    check("the same person twice → one notification", sent === 1);
    sent = await notify({ recipients: [nStranger._id], event: "order_accepted", message: goodMessage, actorId: nStranger._id });
    check("the person who acted is never told → 0", sent === 0);
    check("...so the stranger has exactly the one", (await inbox(nStrangerToken)).body?.total === 1);

    // ============ Notifications: alerts + announcements (Step 15.2) ============
    const aSeller = await User.create({ name: "Alert Seller", email: "aseller@test.com", passwordHash: "x", role: "seller" });
    const aCustomer = await User.create({ name: "Alert Customer", email: "acustomer@test.com", passwordHash: "x", role: "customer" });
    const aCustomer2 = await User.create({ name: "Alert Customer 2", email: "acustomer2@test.com", passwordHash: "x", role: "customer" });
    const aBystander = await User.create({ name: "Alert Bystander", email: "abystander@test.com", passwordHash: "x", role: "customer" });
    const aSellerToken = tokenFor(aSeller);
    const aCustomerToken = tokenFor(aCustomer);
    const aCustomer2Token = tokenFor(aCustomer2);
    const aBystanderToken = tokenFor(aBystander);

    const aShop = await Shop.create({ owner: aSeller._id, name: "Alert Shop", phone: "61" });
    const aOtherShop = await Shop.create({ owner: aSeller._id, name: "Alert Other Shop", phone: "62" });
    const aSugar = await Product.create({ name: "Alert Sugar", nameAr: "سكر التنبيه", category: category._id, unit: "kg" });
    // The same product at two shops: two different prices, two different listings.
    const aListing = await Listing.create({ shop: aShop._id, product: aSugar._id, price: 12 });
    const aOtherListing = await Listing.create({ shop: aOtherShop._id, product: aSugar._id, price: 11 });
    await req("POST", "/api/cart/items", { token: aCustomerToken, body: { listing: aListing.id, quantity: 1 } });
    await req("POST", "/api/cart/items", { token: aBystanderToken, body: { listing: aOtherListing.id, quantity: 1 } });

    const editListing = (body, token = aSellerToken) => req("PATCH", `/api/listings/${aListing.id}`, { token, body });
    const alerts = (token, query = "") => inbox(token, "?type=alert" + query);

    console.log("\nPrice drop alerts (for items in a customer's cart)");

    r = await editListing({ price: 9 });
    check("the seller lowers the price 12 → 9 → 200", r.status === 200);
    r = await alerts(aCustomerToken);
    let alert = r.body?.notifications?.[0];
    check("the customer with it in their cart gets one price_drop alert", r.body?.total === 1 && alert?.event === "price_drop" && alert?.type === "alert");
    check("...linking the listing, the product and the shop", alert?.link?.listing === aListing.id && alert?.link?.product === String(aSugar._id) && alert?.link?.shop === String(aShop._id));
    check("...English text: new price, old price", alert?.title === "Price drop" && alert?.body === "Alert Sugar at Alert Shop is now ₪9.00 (was ₪12.00). It's in your cart.");
    check("...Arabic text uses the Arabic product name", alert?.titleAr === "انخفض السعر" && alert?.bodyAr?.includes("سكر التنبيه") && alert?.bodyAr?.includes("₪9.00") && alert?.bodyAr?.includes("₪12.00"));
    check("same product from ANOTHER shop in the cart → no alert (a different price)", (await inbox(aBystanderToken)).body?.total === 0);
    check("an empty cart → no alert", (await inbox(aCustomer2Token)).body?.total === 0);
    check("the seller who changed it → nothing", (await inbox(aSellerToken)).body?.total === 0);

    await editListing({ price: 8 });
    r = await alerts(aCustomerToken);
    check("a second drop while the first is unread → still ONE alert", r.body?.total === 1);
    check("...showing the latest price", r.body?.notifications?.[0]?.body?.includes("₪8.00 (was ₪9.00)"));

    await editListing({ price: 10 });
    await editListing({ price: 10 });
    r = await alerts(aCustomerToken);
    check("a price rise, then the same price again → nothing new", r.body?.total === 1 && r.body.notifications[0].body.includes("₪8.00"));

    await req("PATCH", `/api/notifications/${r.body?.notifications?.[0]?._id}/read`, { token: aCustomerToken });
    await editListing({ price: 7 });
    r = await alerts(aCustomerToken);
    check("once read, the next drop is a NEW alert (2 in total, 1 unread)", r.body?.total === 2 && (await alerts(aCustomerToken, "&unread=true")).body?.total === 1);

    await editListing({ inStock: false });
    check("out of stock → no alert", (await alerts(aCustomerToken)).body?.total === 2);
    await editListing({ price: 6 });
    check("a price drop while out of stock → no alert", (await alerts(aCustomerToken)).body?.total === 2);

    await editListing({ inStock: true });
    r = await alerts(aCustomerToken);
    alert = r.body?.notifications?.[0];
    check("back in stock → back_in_stock alert", alert?.event === "back_in_stock" && alert?.title === "Back in stock");
    check("...with the current price", alert?.body === "Alert Sugar at Alert Shop is back in stock, ₪6.00. It's in your cart.");
    check("...replacing the unread price alert for the same item (still 2, 1 unread)", r.body?.total === 2 && (await unreadCount(aCustomerToken)) === 1);

    r = await req("POST", "/api/seller/listings/confirm", { token: aSellerToken, body: { listingIds: [aListing.id] } });
    check("confirming the price (no change) → no alert", r.status === 200 && (await alerts(aCustomerToken)).body?.total === 2);

    await req("POST", "/api/cart/items", { token: aCustomer2Token, body: { listing: aListing.id, quantity: 3 } });
    await editListing({ price: 5 });
    check("every cart that holds it is told: the second customer gets one", (await alerts(aCustomer2Token)).body?.total === 1);
    r = await alerts(aCustomerToken);
    check("...and the first customer's unread alert is replaced by the newest", r.body?.total === 2 && r.body.notifications[0].event === "price_drop" && r.body.notifications[0].body.includes("₪5.00 (was ₪6.00)"));

    await req("PATCH", `/api/admin/shops/${aShop._id}/lock`, { token: adminToken, body: { locked: true, reason: "alert test" } });
    r = await editListing({ price: 4 }, adminToken);
    check("shop locked: a price drop → 200 but no alert", r.status === 200 && (await alerts(aCustomer2Token)).body?.notifications?.[0]?.body?.includes("₪5.00"));
    await req("PATCH", `/api/admin/shops/${aShop._id}/lock`, { token: adminToken, body: { locked: false } });

    await req("PATCH", `/api/admin/products/${aSugar._id}/active`, { token: adminToken, body: { isActive: false } });
    r = await editListing({ price: 3 });
    check("product hidden by an admin: a price drop → 200 but no alert", r.status === 200 && (await alerts(aCustomer2Token)).body?.notifications?.[0]?.body?.includes("₪5.00"));
    await req("PATCH", `/api/admin/products/${aSugar._id}/active`, { token: adminToken, body: { isActive: true } });

    await editListing({ price: 2 });
    r = await alerts(aCustomer2Token);
    check("shop and product back to normal → alerts work again", r.body?.total === 1 && r.body.notifications[0].body.includes("₪2.00 (was ₪3.00)"));

    console.log("\nNew review alerts (to the shop's owner)");

    const alertReviewPass = await completedOrderFor(aCustomer._id, aShop._id);
    r = await req("POST", `/api/shops/${aShop._id}/reviews`, { token: aCustomerToken, body: { rating: 4, comment: "Good sugar" } });
    await dropOrders(alertReviewPass);
    check("a customer reviews the shop → 201", r.status === 201);
    const aReviewId = r.body?.review?._id;
    r = await alerts(aSellerToken);
    alert = r.body?.notifications?.[0];
    check("the owner gets a new_review alert", r.body?.total === 1 && alert?.event === "new_review" && alert?.type === "alert");
    check("...naming the shop and the stars, in both languages", alert?.body === "Alert Shop got a 4★ review." && alert?.bodyAr === "حصل Alert Shop على تقييم 4★.");
    check("...linking the shop", alert?.link?.shop === String(aShop._id));
    check("the reviewer isn't told", (await inbox(aCustomerToken)).body?.notifications?.every((n) => n.event !== "new_review"));

    r = await req("PATCH", `/api/reviews/${aReviewId}`, { token: aCustomerToken, body: { rating: 2 } });
    check("editing the review → 200, but no second alert", r.status === 200 && (await alerts(aSellerToken)).body?.total === 1);

    console.log("\nPOST /api/admin/announcements");

    const announcement = { title: "  Eid opening hours  ", titleAr: "ساعات العمل في العيد", body: "Shops close at 2pm on Eid.", bodyAr: "تغلق المحلات الساعة 2 ظهراً في العيد." };

    r = await req("POST", "/api/admin/announcements", { body: announcement });
    check("no token → 401", r.status === 401);
    r = await req("POST", "/api/admin/announcements", { token: aCustomerToken, body: announcement });
    check("a customer → 403", r.status === 403);
    r = await req("POST", "/api/admin/announcements", { token: aSellerToken, body: announcement });
    check("a seller → 403", r.status === 403);

    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: {} });
    check("nothing sent → 400 'Title is required'", r.status === 400 && r.body?.error === "Title is required");
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: { ...announcement, titleAr: undefined } });
    check("no Arabic title → 400 'Arabic title is required'", r.status === 400 && r.body?.error === "Arabic title is required");
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: { ...announcement, title: "x".repeat(101) } });
    check("a 101-character title → 400", r.status === 400 && r.body?.error === "Title is too long (max 100 characters)");
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: { ...announcement, audience: "everyone" } });
    check("an unknown audience → 400", r.status === 400 && r.body?.error === "Audience must be all, customers or sellers");

    const aSuspended = await User.create({ name: "Alert Suspended", email: "asuspended@test.com", passwordHash: "x", role: "customer", status: "suspended" });
    const activeCount = (roles) => User.countDocuments({ role: { $in: roles }, status: { $ne: "suspended" } });

    let expected = await activeCount(["customer"]);
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: { ...announcement, audience: "customers" } });
    check("audience customers → 201, sent to every customer who isn't suspended", r.status === 201 && r.body?.audience === "customers" && r.body?.sent === expected);
    r = await inbox(aCustomerToken, "?type=announcement");
    alert = r.body?.notifications?.[0];
    check("a customer gets it: event + type announcement", r.body?.total === 1 && alert?.event === "announcement" && alert?.type === "announcement");
    check("...with the admin's text as written (spaces trimmed)", alert?.title === "Eid opening hours" && alert?.bodyAr === announcement.bodyAr);
    check("a seller doesn't get the customers' one", (await inbox(aSellerToken, "?type=announcement")).body?.total === 0);
    check("a suspended customer doesn't get it", (await Notification.countDocuments({ recipient: aSuspended._id })) === 0);

    expected = await activeCount(["seller"]);
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: { ...announcement, audience: "sellers" } });
    check("audience sellers → sent to every seller who isn't suspended", r.status === 201 && r.body?.sent === expected);
    check("...the seller gets it, the customer doesn't get a second one", (await inbox(aSellerToken, "?type=announcement")).body?.total === 1 && (await inbox(aCustomerToken, "?type=announcement")).body?.total === 1);

    expected = await activeCount(["customer", "seller"]);
    r = await req("POST", "/api/admin/announcements", { token: adminToken, body: announcement });
    check("no audience → everyone (customers + sellers)", r.status === 201 && r.body?.audience === "all" && r.body?.sent === expected);
    check("...both got it", (await inbox(aSellerToken, "?type=announcement")).body?.total === 2 && (await inbox(aCustomerToken, "?type=announcement")).body?.total === 2);

    const adminIds = (await User.find({ role: "admin" }).select("_id")).map((u) => u._id);
    check("no admin ever receives an announcement", (await Notification.countDocuments({ type: "announcement", recipient: { $in: adminIds } })) === 0);

    const { sendNotifications } = require("../utils/notify");
    let threw = false;
    try {
      await sendNotifications({ recipients: [aCustomer._id], event: "not_a_real_event", message: goodMessage });
    } catch {
      threw = true;
    }
    check("sendNotifications (used by announcements) DOES report errors", threw);

    // ============ Notifications: account notices for sellers (Step 15.3) ============
    const sSellerA = await User.create({ name: "Notice Seller A", email: "nsa@test.com", passwordHash: "x", role: "seller" });
    const sSellerB = await User.create({ name: "Notice Seller B", email: "nsb@test.com", passwordHash: "x", role: "seller" });
    const sSellerC = await User.create({ name: "Notice Seller C", email: "nsc@test.com", passwordHash: "x", role: "seller" });
    const sSellerD = await User.create({ name: "Notice Seller D", email: "nsd@test.com", passwordHash: "x", role: "seller" });
    const sSellerAToken = tokenFor(sSellerA);
    const sSellerBToken = tokenFor(sSellerB);
    const sSellerCToken = tokenFor(sSellerC);

    // Seller A has TWO shops, both selling the same product (which A created).
    const sShopA1 = await Shop.create({ owner: sSellerA._id, name: "Notice Shop A1", phone: "71" });
    const sShopA2 = await Shop.create({ owner: sSellerA._id, name: "Notice Shop A2", phone: "72" });
    const sShopB = await Shop.create({ owner: sSellerB._id, name: "Notice Shop B", phone: "73" });
    const sShopD = await Shop.create({ owner: sSellerD._id, name: "Notice Shop D", phone: "74" });
    const sProduct = await Product.create({ name: "Notice Flour", nameAr: "طحين", category: category._id, createdBy: sSellerA._id });
    await Listing.create({ shop: sShopA1._id, product: sProduct._id, price: 5 });
    await Listing.create({ shop: sShopA2._id, product: sProduct._id, price: 6 });
    await Listing.create({ shop: sShopB._id, product: sProduct._id, price: 7 });

    const notices = (token, query = "") => inbox(token, "?type=account" + query);
    const adminNotices = () => Notification.countDocuments({ recipient: admin._id, type: "account" });

    console.log("\nAccount notices: shop locked / unlocked");

    r = await req("PATCH", `/api/admin/shops/${sShopA1._id}/lock`, { token: adminToken, body: { locked: true, reason: "missing licence" } });
    check("an admin locks a shop → 200", r.status === 200);
    r = await notices(sSellerAToken);
    let notice = r.body?.notifications?.[0];
    check("the owner gets shop_locked (type account)", r.body?.total === 1 && notice?.event === "shop_locked" && notice?.type === "account");
    check("...with the admin's reason, in both languages", notice?.body?.includes("Reason: missing licence") && notice?.bodyAr?.includes("السبب: missing licence"));
    check("...linking the shop", notice?.link?.shop === String(sShopA1._id));

    r = await req("PATCH", `/api/admin/shops/${sShopA1._id}/lock`, { token: adminToken, body: { locked: true, reason: "again" } });
    check("locking it again → 409, and no second notice", r.status === 409 && (await notices(sSellerAToken)).body?.total === 1);

    await req("PATCH", `/api/admin/shops/${sShopA1._id}/lock`, { token: adminToken, body: { locked: false } });
    r = await notices(sSellerAToken);
    check("unlock → shop_unlocked, saying it's open again", r.body?.total === 2 && r.body.notifications[0].event === "shop_unlocked" && r.body.notifications[0].body === "An admin reopened Notice Shop A1. Customers can see it again.");

    // A shop the seller had closed themselves goes back to CLOSED when unlocked,
    // and the notice must say so.
    await Shop.updateOne({ _id: sShopA2._id }, { isActive: false });
    await req("PATCH", `/api/admin/shops/${sShopA2._id}/lock`, { token: adminToken, body: { locked: true, reason: "check" } });
    await req("PATCH", `/api/admin/shops/${sShopA2._id}/lock`, { token: adminToken, body: { locked: false } });
    r = await notices(sSellerAToken);
    check("unlocking a shop the seller had closed → 'still closed' text", r.body?.notifications?.[0]?.body === "An admin unlocked Notice Shop A2. It's still closed: you can open it again yourself.");
    await Shop.updateOne({ _id: sShopA2._id }, { isActive: true });

    console.log("\nAccount notices: the verified badge");

    r = await req("PATCH", `/api/admin/shops/${sShopB._id}/verify`, { token: adminToken, body: { isVerified: true } });
    r = await notices(sSellerBToken);
    check("verify → the owner gets shop_verified", r.body?.total === 1 && r.body.notifications[0].event === "shop_verified" && r.body.notifications[0].body === "Notice Shop B is now verified. Customers will see the verified badge.");
    r = await req("PATCH", `/api/admin/shops/${sShopB._id}/verify`, { token: adminToken, body: { isVerified: true } });
    check("verify again (no change) → 200, no second notice", r.status === 200 && (await notices(sSellerBToken)).body?.total === 1);
    await req("PATCH", `/api/admin/shops/${sShopB._id}/verify`, { token: adminToken, body: { isVerified: false } });
    r = await notices(sSellerBToken);
    check("remove the badge → shop_unverified", r.body?.total === 2 && r.body.notifications[0].event === "shop_unverified");
    await req("PATCH", `/api/admin/shops/${sShopB._id}/verify`, { token: adminToken, body: { isVerified: false } });
    check("remove it again (no change) → no notice", (await notices(sSellerBToken)).body?.total === 2);

    console.log("\nAccount notices: product hidden / shown");

    const productNotices = async (token, event) => (await notices(token)).body?.notifications?.filter((n) => n.event === event).length;

    r = await req("PATCH", `/api/admin/products/${sProduct._id}/active`, { token: adminToken, body: { isActive: false } });
    check("an admin hides a product → 200", r.status === 200);
    check("seller A (created it AND lists it in two shops) gets exactly ONE product_hidden", (await productNotices(sSellerAToken, "product_hidden")) === 1);
    check("seller B (lists it) gets one too", (await productNotices(sSellerBToken, "product_hidden")) === 1);
    notice = (await notices(sSellerBToken)).body?.notifications?.[0];
    check("...linking the product, with the Arabic name in the Arabic text", notice?.link?.product === String(sProduct._id) && notice?.bodyAr?.includes("طحين"));

    await req("PATCH", `/api/admin/products/${sProduct._id}/active`, { token: adminToken, body: { isActive: false } });
    check("hide it again (no change) → no second notice", (await productNotices(sSellerAToken, "product_hidden")) === 1 && (await productNotices(sSellerBToken, "product_hidden")) === 1);

    await req("PATCH", `/api/admin/products/${sProduct._id}/active`, { token: adminToken, body: { isActive: true } });
    check("show it again → product_shown for both", (await productNotices(sSellerAToken, "product_shown")) === 1 && (await productNotices(sSellerBToken, "product_shown")) === 1);

    // A product an ADMIN created, listed only by seller B: the admin creator
    // isn't a seller, so only B is told.
    const sAdminProduct = await Product.create({ name: "Notice Admin Salt", nameAr: "ملح", category: category._id, createdBy: admin._id });
    await Listing.create({ shop: sShopB._id, product: sAdminProduct._id, price: 2 });
    await req("PATCH", `/api/admin/products/${sAdminProduct._id}/active`, { token: adminToken, body: { isActive: false } });
    check("admin-created product: the seller who lists it is told", (await productNotices(sSellerBToken, "product_hidden")) === 2);
    check("...seller A (doesn't list it) isn't", (await productNotices(sSellerAToken, "product_hidden")) === 1);

    // A product its creator added but nobody lists yet: the creator is still told.
    const sLonely = await Product.create({ name: "Notice Lonely", nameAr: "وحيد", category: category._id, createdBy: sSellerC._id });
    await req("PATCH", `/api/admin/products/${sLonely._id}/active`, { token: adminToken, body: { isActive: false } });
    check("a product nobody lists → its creator is told", (await productNotices(sSellerCToken, "product_hidden")) === 1);

    // An old product: no creator stored, nobody lists it. Nobody to tell, no crash.
    const sOrphan = await Product.create({ name: "Notice Orphan", nameAr: "يتيم", category: category._id });
    r = await req("PATCH", `/api/admin/products/${sOrphan._id}/active`, { token: adminToken, body: { isActive: false } });
    check("no creator and no listings → still 200", r.status === 200);

    check("the admin who did all this gets no account notices", (await adminNotices()) === 0);

    console.log("\nSuspending a seller sends no shop notices");
    r = await req("PATCH", `/api/admin/users/${sSellerD._id}/status`, { token: adminToken, body: { status: "suspended", reason: "notice test" } });
    check("suspending a seller locks their shop", r.status === 200 && r.body?.shopsLocked === 1);
    check("...but sends them no shop_locked notice", (await Notification.countDocuments({ recipient: sSellerD._id })) === 0);
    r = await req("PATCH", `/api/admin/users/${sSellerD._id}/status`, { token: adminToken, body: { status: "active" } });
    check("switching them back on unlocks it, again with no notice", r.status === 200 && r.body?.shopsUnlocked === 1 && (await Notification.countDocuments({ recipient: sSellerD._id })) === 0);

    // ================= Offers (Step 15.4) =================
    const Offer = require("../models/Offer");
    const oSeller = await User.create({ name: "Offer Seller", email: "oseller@test.com", passwordHash: "x", role: "seller" });
    const oOtherSeller = await User.create({ name: "Offer Other Seller", email: "oother@test.com", passwordHash: "x", role: "seller" });
    const oSellerToken = tokenFor(oSeller);
    const oShop1 = await Shop.create({ owner: oSeller._id, name: "Offer Shop 1", phone: "81" });
    const oShop2 = await Shop.create({ owner: oSeller._id, name: "Offer Shop 2", phone: "82" });
    const oShopClosed = await Shop.create({ owner: oSeller._id, name: "Offer Shop Closed", phone: "83", isActive: false });
    const oShopLocked = await Shop.create({ owner: oSeller._id, name: "Offer Shop Locked", phone: "84" });
    const oOtherShop = await Shop.create({ owner: oOtherSeller._id, name: "Offer Other Shop", phone: "85" });
    await req("PATCH", `/api/admin/shops/${oShopLocked._id}/lock`, { token: adminToken, body: { locked: true, reason: "offer test" } });

    const oRice = await Product.create({ name: "Offer Rice", nameAr: "أرز العرض", category: category._id });
    const oUnsold = await Product.create({ name: "Offer Unsold", nameAr: "غير مباع", category: category._id });
    const oHidden = await Product.create({ name: "Offer Hidden", nameAr: "مخفي", category: category._id, isActive: false });
    const oRiceListing = await Listing.create({ shop: oShop1._id, product: oRice._id, price: 5 });
    await Listing.create({ shop: oShop1._id, product: oHidden._id, price: 5 });

    // The shop's customers, with orders in different states.
    const makeCustomer = (name, extra = {}) =>
      User.create({ name, email: `${name.toLowerCase().replace(/ /g, ".")}@test.com`, passwordHash: "x", role: "customer", ...extra });
    const makeOfferOrder = (who, status) =>
      Order.create({
        customer: who._id,
        shop: oShop1._id,
        items: [{ listing: oRiceListing._id, product: oRice._id, productName: "Offer Rice", productNameAr: "أرز العرض", priceAtOrder: 5, quantity: 1 }],
        subtotal: 5,
        total: 5,
        contactPhone: "0599",
        status,
      });
    const oPending = await makeCustomer("Offer Pending");
    const oCompleted = await makeCustomer("Offer Completed");
    const oRepeat = await makeCustomer("Offer Repeat");
    const oCancelledOnly = await makeCustomer("Offer Cancelled Only");
    const oNever = await makeCustomer("Offer Never");
    const oSuspended = await makeCustomer("Offer Suspended", { status: "suspended" });
    await makeOfferOrder(oPending, "pending");
    await makeOfferOrder(oCompleted, "completed");
    await makeOfferOrder(oRepeat, "pending");
    await makeOfferOrder(oRepeat, "completed");
    await makeOfferOrder(oRepeat, "accepted");
    await makeOfferOrder(oCancelledOnly, "cancelled");
    await makeOfferOrder(oSuspended, "pending");
    const offerCount = (who) => Notification.countDocuments({ recipient: who._id, type: "offer" });

    const inAWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const offerBody = (extra = {}) => ({
      shop: String(oShop1._id),
      title: "20% off rice",
      titleAr: "خصم 20% على الأرز",
      body: "This week only.",
      bodyAr: "هذا الأسبوع فقط.",
      endsAt: inAWeek,
      ...extra,
    });
    const sellerPost = (body) => req("POST", "/api/seller/offers", { token: oSellerToken, body });
    const adminPost = (body) => req("POST", "/api/admin/offers", { token: adminToken, body });

    console.log("\nPOST /api/seller/offers (who may post)");

    r = await req("POST", "/api/seller/offers", { body: offerBody() });
    check("no token → 401", r.status === 401);
    r = await req("POST", "/api/seller/offers", { token: customerToken, body: offerBody() });
    check("a customer → 403", r.status === 403);
    r = await req("POST", "/api/seller/offers", { token: adminToken, body: offerBody() });
    check("an admin on the SELLER route → 403 (admins use /api/admin/offers)", r.status === 403);
    r = await req("POST", "/api/admin/offers", { token: oSellerToken, body: offerBody() });
    check("a seller on the ADMIN route → 403", r.status === 403);

    console.log("\nPOST /api/seller/offers (checks)");

    r = await sellerPost({});
    check("nothing sent → 400 'Shop is required'", r.status === 400 && r.body?.error === "Shop is required");
    r = await sellerPost(offerBody({ shop: "abc" }));
    check("a malformed shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await sellerPost(offerBody({ shop: FAKE_ID }));
    check("an unknown shop → 400 'Shop not found'", r.status === 400 && r.body?.error === "Shop not found");
    r = await sellerPost(offerBody({ shop: String(oOtherShop._id) }));
    check("someone else's shop → 403", r.status === 403);
    r = await sellerPost(offerBody({ shop: String(oShopClosed._id) }));
    check("my closed shop → 409", r.status === 409 && r.body?.error === "Offer Shop Closed is closed, so it can't post offers");
    r = await sellerPost(offerBody({ shop: String(oShopLocked._id) }));
    check("my LOCKED shop → 403 shop_locked, with the admin's reason", r.status === 403 && r.body?.code === "shop_locked" && r.body?.error?.includes("offer test"));
    r = await sellerPost(offerBody({ titleAr: undefined }));
    check("no Arabic title → 400", r.status === 400 && r.body?.error === "Arabic title is required");
    r = await sellerPost(offerBody({ endsAt: undefined }));
    check("no end date → 400 'End date is required'", r.status === 400 && r.body?.error === "End date is required");
    r = await sellerPost(offerBody({ endsAt: "banana" }));
    check("an end date that isn't a date → 400", r.status === 400 && r.body?.error === "End date must be a valid date");
    r = await sellerPost(offerBody({ endsAt: "2020-01-01" }));
    check("an end date in the past → 400", r.status === 400 && r.body?.error === "End date must be in the future");
    r = await sellerPost(offerBody({ product: "abc" }));
    check("a malformed product id → 400", r.status === 400 && r.body?.error === "Invalid product id");
    r = await sellerPost(offerBody({ product: String(oUnsold._id) }));
    check("a product this shop doesn't sell → 400", r.status === 400 && r.body?.error === "This shop does not sell that product");
    r = await sellerPost(offerBody({ product: String(oHidden._id) }));
    check("a product an admin has hidden → 400", r.status === 400 && r.body?.error === "Product not found");
    check("none of those refused posts created an offer", (await Offer.countDocuments({})) === 0);

    console.log("\nPOST /api/seller/offers (posting, and who is told)");

    r = await sellerPost(offerBody({ product: String(oRice._id), title: "  20% off rice  " }));
    const sellerOffer = r.body?.offer;
    check("a seller posts an offer → 201", r.status === 201);
    check("...switched on, about the product, posted by the seller (name + role)", sellerOffer?.isActive === true && sellerOffer?.product?.name === "Offer Rice" && sellerOffer?.createdBy?.name === "Offer Seller" && sellerOffer?.createdBy?.role === "seller");
    check("...text trimmed, end date stored", sellerOffer?.title === "20% off rice" && sellerOffer?.endsAt === inAWeek);
    check("notified = 3 (pending, completed, the repeat customer once; not the suspended one)", r.body?.notified === 3);

    r = await inbox(tokenFor(oPending), "?type=offer");
    alert = r.body?.notifications?.[0];
    check("a customer with a pending order gets it: event + type offer", r.body?.total === 1 && alert?.event === "offer" && alert?.type === "offer");
    check("...the shop's name in front of the offer's own title, both languages", alert?.title === "Offer Shop 1: 20% off rice" && alert?.titleAr === "Offer Shop 1: خصم 20% على الأرز" && alert?.body === "This week only.");
    check("...linking the offer, the shop and the product", alert?.link?.offer === sellerOffer?._id && alert?.link?.shop === String(oShop1._id) && alert?.link?.product === String(oRice._id));
    check("a customer with a completed order gets it", (await offerCount(oCompleted)) === 1);
    check("a customer with THREE orders gets it once", (await offerCount(oRepeat)) === 1);
    check("a customer whose only order was cancelled doesn't", (await offerCount(oCancelledOnly)) === 0);
    check("a customer who never ordered doesn't", (await offerCount(oNever)) === 0);
    check("a suspended customer doesn't", (await offerCount(oSuspended)) === 0);

    console.log("\nThe seller's limit: one offer per shop per day");

    r = await sellerPost(offerBody());
    check("a second offer for the same shop today → 429 offer_limit_reached", r.status === 429 && r.body?.code === "offer_limit_reached");
    r = await req("PATCH", `/api/seller/offers/${sellerOffer?._id}`, { token: oSellerToken, body: { isActive: false } });
    check("the seller switches their offer off → 200", r.status === 200 && r.body?.offer?.isActive === false);
    r = await sellerPost(offerBody());
    check("...and still can't post again today (switched-off ones count)", r.status === 429);
    r = await sellerPost(offerBody({ shop: String(oShop2._id), title: "Shop 2 deal" }));
    const sellerOffer2 = r.body?.offer;
    check("one of my OTHER shops can still post today → 201", r.status === 201 && r.body?.notified === 0);
    check("customers weren't told about the refused posts", (await offerCount(oPending)) === 1);

    console.log("\nPATCH /api/seller/offers/:id");

    r = await req("PATCH", `/api/seller/offers/${sellerOffer?._id}`, { token: oSellerToken, body: { isActive: true } });
    check("a seller can't switch an offer back ON → 403", r.status === 403 && r.body?.error === "Only an admin can switch an offer back on");
    r = await req("PATCH", `/api/admin/offers/${sellerOffer?._id}`, { token: adminToken, body: { isActive: true } });
    check("an admin can → 200", r.status === 200 && r.body?.offer?.isActive === true);

    r = await req("PATCH", `/api/seller/offers/${sellerOffer?._id}`, { token: oSellerToken, body: { title: "25% off rice", shop: String(oOtherShop._id) } });
    check("the seller edits the title → 200", r.status === 200 && r.body?.offer?.title === "25% off rice");
    check("...the shop can't be changed (stripped)", r.body?.offer?.shop?._id === String(oShop1._id));
    check("...and editing re-sends nothing", (await offerCount(oPending)) === 1);
    check("...the notification already sent keeps the old title", (await inbox(tokenFor(oPending), "?type=offer")).body?.notifications?.[0]?.title === "Offer Shop 1: 20% off rice");

    r = await req("PATCH", `/api/seller/offers/${sellerOffer?._id}`, { token: oSellerToken, body: { endsAt: "2020-01-01" } });
    check("an end date in the past → 400", r.status === 400);
    r = await req("PATCH", "/api/seller/offers/abc", { token: oSellerToken, body: { title: "x" } });
    check("a malformed id → 400", r.status === 400 && r.body?.error === "Invalid offer id");
    r = await req("PATCH", `/api/seller/offers/${FAKE_ID}`, { token: oSellerToken, body: { title: "x" } });
    check("an unknown offer → 404", r.status === 404);

    console.log("\nPOST /api/admin/offers");

    r = await adminPost(offerBody({ title: "Admin deal 1" }));
    const adminOffer1 = r.body?.offer;
    check("an admin posts for a seller's shop → 201, posted by an admin", r.status === 201 && adminOffer1?.createdBy?.role === "admin" && r.body?.notified === 3);
    r = await adminPost(offerBody({ title: "Admin deal 2" }));
    const adminOffer2 = r.body?.offer;
    check("...and another the same day → 201 (no limit for admins)", r.status === 201);
    check("each offer notifies the customers (3 offers so far)", (await offerCount(oPending)) === 3);
    r = await adminPost(offerBody({ shop: String(oShopClosed._id) }));
    check("an admin, closed shop → 409", r.status === 409);
    r = await adminPost(offerBody({ shop: String(oShopLocked._id) }));
    check("an admin, locked shop → 409 (not 403: unlock it first)", r.status === 409);

    r = await req("PATCH", `/api/seller/offers/${adminOffer1?._id}`, { token: oSellerToken, body: { title: "mine now" } });
    check("the seller can't edit an admin's offer on their shop → 403", r.status === 403 && r.body?.error === "You can only edit offers you posted");
    r = await req("PATCH", `/api/admin/offers/${sellerOffer2?._id}`, { token: adminToken, body: { body: "Edited by an admin." } });
    check("an admin edits a seller's offer → 200", r.status === 200 && r.body?.offer?.body === "Edited by an admin.");

    console.log("\nGET /api/seller/offers and /api/admin/offers");

    r = await req("GET", "/api/seller/offers", { token: oSellerToken });
    check("the seller sees all their shops' offers, including the admin's (4)", r.status === 200 && r.body?.total === 4);
    check("...newest first, with who posted each", r.body?.offers?.[0]?.title === "Admin deal 2" && r.body.offers.every((o) => o.createdBy?.role));
    r = await req("GET", `/api/seller/offers?shop=${oShop2._id}`, { token: oSellerToken });
    check("?shop= one of mine → that shop's offers", r.body?.total === 1);
    r = await req("GET", `/api/seller/offers?shop=${oOtherShop._id}`, { token: oSellerToken });
    check("?shop= someone else's → 403", r.status === 403);
    r = await req("GET", `/api/admin/offers?shop=${oShop1._id}`, { token: adminToken });
    check("an admin sees any shop's offers", r.status === 200 && r.body?.total === 3);

    console.log("\nGET /api/offers and /api/shops/:shopId/offers (public)");

    // One that has ended (posted straight into the database: the API refuses
    // past dates) and one an admin switched off. Neither should show.
    await Offer.create({ shop: oShop1._id, title: "Old deal", titleAr: "قديم", body: "x", bodyAr: "x", endsAt: new Date(Date.now() - 1000), createdBy: oSeller._id });
    await req("PATCH", `/api/admin/offers/${adminOffer2?._id}`, { token: adminToken, body: { isActive: false } });

    r = await req("GET", `/api/shops/${oShop1._id}/offers`);
    check("a shop's page: only its current offers (not ended, not switched off)", r.status === 200 && r.body?.total === 2 && r.body.offers.every((o) => ["25% off rice", "Admin deal 1"].includes(o.title)));
    check("...with the shop's public fields, the product, and NOT who posted it", r.body?.offers?.some((o) => o.product?.name === "Offer Rice") && r.body.offers.every((o) => o.shop?.name === "Offer Shop 1" && o.createdBy === undefined && o.shop?.owner === undefined));

    r = await req("GET", "/api/offers");
    check("all current offers, every open shop (3)", r.status === 200 && r.body?.total === 3);

    await req("PATCH", `/api/admin/shops/${oShop2._id}/lock`, { token: adminToken, body: { locked: true, reason: "public list test" } });
    check("a locked shop's offers disappear from the public list", (await req("GET", "/api/offers")).body?.total === 2);
    r = await req("GET", `/api/shops/${oShop2._id}/offers`);
    check("...and its own offers page → 404, like its page", r.status === 404);
    await req("PATCH", `/api/admin/shops/${oShop2._id}/lock`, { token: adminToken, body: { locked: false } });

    await req("PATCH", `/api/admin/products/${oRice._id}/active`, { token: adminToken, body: { isActive: false } });
    r = await req("GET", `/api/shops/${oShop1._id}/offers`);
    const riceOffer = r.body?.offers?.find((o) => o.title === "25% off rice");
    check("product hidden after posting → the offer stays, product null", r.body?.total === 2 && riceOffer && riceOffer.product === null);
    await req("PATCH", `/api/admin/products/${oRice._id}/active`, { token: adminToken, body: { isActive: true } });

    r = await req("GET", "/api/shops/abc/offers");
    check("a malformed shop id → 400", r.status === 400);
    r = await req("GET", `/api/shops/${FAKE_ID}/offers`);
    check("an unknown shop → 404", r.status === 404);

    // ============ Notifications: mute settings on the profile (Step 15.5) ============
    const mSeller = await User.create({ name: "Mute Seller", email: "mseller@test.com", passwordHash: "x", role: "seller" });
    const mCustomer = await User.create({ name: "Mute Customer", email: "mcustomer@test.com", passwordHash: "x", role: "customer" });
    const mOther = await User.create({ name: "Mute Other", email: "mother@test.com", passwordHash: "x", role: "customer" });
    const mSellerToken = tokenFor(mSeller);
    const mCustomerToken = tokenFor(mCustomer);
    const mOtherToken = tokenFor(mOther);
    const mShop = await Shop.create({ owner: mSeller._id, name: "Mute Shop", phone: "91" });
    const mTea = await Product.create({ name: "Mute Tea", nameAr: "شاي", category: category._id });
    const mListing = await Listing.create({ shop: mShop._id, product: mTea._id, price: 10 });
    // Both customers have ordered at the shop AND have the tea in their cart, so
    // both would get its offers and its price alerts. One of them mutes.
    const mOrderLine = { listing: mListing._id, product: mTea._id, productName: "Mute Tea", productNameAr: "شاي", priceAtOrder: 10, quantity: 1 };
    const mOrder = await Order.create({ customer: mCustomer._id, shop: mShop._id, items: [mOrderLine], subtotal: 10, total: 10, contactPhone: "0599", status: "pending" });
    await Order.create({ customer: mOther._id, shop: mShop._id, items: [mOrderLine], subtotal: 10, total: 10, contactPhone: "0599", status: "completed" });
    await req("POST", "/api/cart/items", { token: mCustomerToken, body: { listing: mListing.id, quantity: 1 } });
    await req("POST", "/api/cart/items", { token: mOtherToken, body: { listing: mListing.id, quantity: 1 } });

    const patchMe = (token, body) => req("PATCH", "/api/auth/me", { token, body });
    const countOf = (who, type) => Notification.countDocuments({ recipient: who._id, type });
    const postMuteOffer = (title) =>
      req("POST", "/api/admin/offers", { token: adminToken, body: { shop: String(mShop._id), title, titleAr: title, body: "b", bodyAr: "b", endsAt: inAWeek } });

    console.log("\nMute settings on the profile (GET/PATCH /api/auth/me)");

    r = await req("POST", "/api/auth/register", { body: { name: "Mute Newcomer", email: "mutenew@test.com", password: "secret123", phone: "0599123123" } });
    check("a new account starts with both switches on", r.status === 201 && r.body?.user?.notificationPrefs?.offers === true && r.body?.user?.notificationPrefs?.alerts === true);
    r = await req("GET", "/api/auth/me", { token: mCustomerToken });
    check("GET /api/auth/me shows them", r.status === 200 && r.body?.user?.notificationPrefs?.offers === true && r.body.user.notificationPrefs.alerts === true);

    r = await patchMe(mCustomerToken, { notificationPrefs: { offers: false } });
    check("switch offers off → 200, alerts left as they were", r.status === 200 && r.body?.user?.notificationPrefs?.offers === false && r.body.user.notificationPrefs.alerts === true);
    r = await req("GET", "/api/auth/me", { token: mCustomerToken });
    check("...and it's saved", r.body?.user?.notificationPrefs?.offers === false);

    r = await patchMe(mCustomerToken, { notificationPrefs: { offers: "no" } });
    check("a switch that isn't true/false → 400", r.status === 400 && r.body?.error === "offers must be true or false");
    r = await patchMe(mCustomerToken, { notificationPrefs: "off" });
    check("settings that aren't an object → 400", r.status === 400 && r.body?.error === "notificationPrefs must be an object");
    r = await patchMe(mCustomerToken, { name: "Mute Customer Renamed" });
    check("editing the name still works, and leaves the switches alone", r.status === 200 && r.body?.user?.name === "Mute Customer Renamed" && r.body.user.notificationPrefs.offers === false);

    console.log("\nMuted offers and alerts aren't sent");

    r = await postMuteOffer("Tea deal");
    check("an offer reaches only the customer who didn't mute offers", r.status === 201 && r.body?.notified === 1 && (await countOf(mOther, "offer")) === 1 && (await countOf(mCustomer, "offer")) === 0);

    r = await patchMe(mCustomerToken, { notificationPrefs: { alerts: false } });
    check("switch alerts off too → both off", r.body?.user?.notificationPrefs?.offers === false && r.body.user.notificationPrefs.alerts === false);
    await req("PATCH", `/api/listings/${mListing.id}`, { token: mSellerToken, body: { price: 8 } });
    check("a price drop alerts only the customer who didn't mute alerts", (await countOf(mOther, "alert")) === 1 && (await countOf(mCustomer, "alert")) === 0);

    await patchMe(mSellerToken, { notificationPrefs: { alerts: false } });
    const muteReviewPass = await completedOrderFor(mCustomer._id, mShop._id);
    r = await req("POST", `/api/shops/${mShop._id}/reviews`, { token: mCustomerToken, body: { rating: 5 } });
    await dropOrders(muteReviewPass);
    check("a seller who muted alerts gets no new_review", r.status === 201 && (await countOf(mSeller, "alert")) === 0);

    console.log("\nWhat can't be muted still arrives");

    await req("PATCH", `/api/orders/${mOrder._id}/status`, { token: mSellerToken, body: { status: "accepted" } });
    check("order updates still arrive (both switches off)", (await countOf(mCustomer, "order")) === 1);
    await req("POST", "/api/admin/announcements", { token: adminToken, body: { title: "t", titleAr: "t", body: "b", bodyAr: "b", audience: "customers" } });
    check("announcements still arrive", (await countOf(mCustomer, "announcement")) === 1);
    await req("PATCH", `/api/admin/shops/${mShop._id}/verify`, { token: adminToken, body: { isVerified: true } });
    check("account notices still arrive (the seller muted alerts)", (await countOf(mSeller, "account")) === 1);

    console.log("\nAn account with no settings stored counts as switched on");

    await User.updateOne({ _id: mOther._id }, { $unset: { notificationPrefs: 1 } });
    const rawOther = await User.collection.findOne({ _id: mOther._id });
    check("(setup) nothing stored in the database", rawOther && rawOther.notificationPrefs === undefined);
    r = await req("GET", "/api/auth/me", { token: mOtherToken });
    check("its profile shows both switches on", r.body?.user?.notificationPrefs?.offers === true && r.body.user.notificationPrefs.alerts === true);
    r = await postMuteOffer("Tea deal 2");
    check("...and it still receives offers", r.body?.notified === 1 && (await countOf(mOther, "offer")) === 2);

    console.log("\nSwitching back on");
    r = await patchMe(mCustomerToken, { notificationPrefs: { offers: true } });
    check("offers back on → 200 (alerts still off)", r.body?.user?.notificationPrefs?.offers === true && r.body.user.notificationPrefs.alerts === false);
    r = await postMuteOffer("Tea deal 3");
    check("...the next offer reaches them again", r.body?.notified === 2 && (await countOf(mCustomer, "offer")) === 1);

    // ============ Checkout: several requests at the same moment ============
    // A double-tap on a phone sends checkouts that OVERLAP: each one reads the
    // full cart before any of them has emptied it. Only one may create orders.
    // This section has its own shop and customer, so the extra orders can't
    // change any count checked earlier in this file.
    console.log("\nCheckout: several requests at the same moment");

    const raceSeller = await User.create({ name: "Race Seller", email: "raceseller@test.com", passwordHash: "x", role: "seller" });
    const raceCustomer = await User.create({ name: "Race Customer", email: "racecustomer@test.com", passwordHash: "x", role: "customer" });
    const raceCustomerToken = tokenFor(raceCustomer);
    const raceShop = await Shop.create({ owner: raceSeller._id, name: "Race Shop", phone: "92" });
    const raceProduct = await Product.create({ name: "Race Rice", nameAr: "أرز", category: category._id });
    const raceListing = await Listing.create({ shop: raceShop._id, product: raceProduct._id, price: 12 });
    await req("POST", "/api/cart/items", { token: raceCustomerToken, body: { listing: raceListing.id, quantity: 2 } });

    const racers = await Promise.all(
      Array.from({ length: 5 }, () =>
        req("POST", "/api/orders", { token: raceCustomerToken, body: { contactPhone: "0599" } })
      )
    );
    const raceWins = racers.filter((x) => x.status === 201);
    const raceLosses = racers.filter((x) => x.status !== 201);
    check("5 checkouts at once → exactly one 201", raceWins.length === 1);
    check(
      "...the other 4 are refused: 409 cart_changed or 400 cart_empty",
      raceLosses.length === 4 &&
        raceLosses.every(
          (x) => (x.status === 409 && x.body?.code === "cart_changed") || (x.status === 400 && x.body?.code === "cart_empty")
        )
    );
    check("...only ONE order exists", (await Order.countDocuments({ customer: raceCustomer._id })) === 1);
    check(
      "...the seller is told once, not five times",
      (await Notification.countDocuments({ recipient: raceSeller._id, event: "order_placed" })) === 1
    );
    r = await req("GET", "/api/cart", { token: raceCustomerToken });
    check("...and the cart is empty", r.body?.cart?.items?.length === 0);

    // ============ Order status: two people move it at the same moment ============
    // The seller taps "accept" while the customer taps "cancel". Both read
    // "pending", and both moves are allowed from pending. Only the FIRST may
    // happen; the other must be refused, not quietly overwrite it.
    console.log("\nOrder status: several changes at the same moment");

    const raceSellerToken = tokenFor(raceSeller);
    const raceLine = { listing: raceListing._id, product: raceProduct._id, productName: "Race Rice", productNameAr: "أرز", priceAtOrder: 12, quantity: 1 };
    const statusRaceOrder = await Order.create({ customer: raceCustomer._id, shop: raceShop._id, items: [raceLine], subtotal: 12, total: 12, contactPhone: "0599", status: "pending" });
    const moveRaceOrder = (token, status) =>
      req("PATCH", `/api/orders/${statusRaceOrder._id}/status`, { token, body: { status } });

    const moves = await Promise.all([
      moveRaceOrder(raceSellerToken, "accepted"),
      moveRaceOrder(raceCustomerToken, "cancelled"),
      moveRaceOrder(raceSellerToken, "accepted"),
      moveRaceOrder(raceCustomerToken, "cancelled"),
      moveRaceOrder(raceSellerToken, "accepted"),
      moveRaceOrder(raceCustomerToken, "cancelled"),
    ]);
    const moveWins = moves.filter((x) => x.status === 200);
    check("6 moves at once → exactly one 200", moveWins.length === 1);
    check(
      "...the others are refused (409 or 403), none crashes",
      moves.filter((x) => x.status === 409 || x.status === 403).length === 5
    );
    const storedRaceOrder = await Order.findById(statusRaceOrder._id);
    check(
      "...the stored status is the winner's, not a later overwrite",
      moveWins.length === 1 && storedRaceOrder.status === moveWins[0].body?.order?.status
    );
    check(
      "...only ONE status notification was sent",
      (await Notification.countDocuments({ "link.order": statusRaceOrder._id })) === 1
    );
    check(
      "...exactly ONE history entry was added, naming the winner",
      storedRaceOrder.statusHistory?.length === 1 &&
        storedRaceOrder.statusHistory[0].status === storedRaceOrder.status &&
        storedRaceOrder.statusHistory[0].by === (storedRaceOrder.status === "accepted" ? "seller" : "customer")
    );
    check(
      "...and cancelledBy matches the winner",
      storedRaceOrder.cancelledBy === (storedRaceOrder.status === "cancelled" ? "customer" : null)
    );

    // ============ Order history: when each step happened, and who did it ============
    // Step 19.2. Every order keeps a list of { status, at, by } entries, and a
    // cancelled order says WHO cancelled it. `by` is a role relative to the
    // order (customer / seller / admin), never a user id.
    console.log("\nOrder history: when each step happened, and who did it");

    const historyCheckout = async () => {
      await req("POST", "/api/cart/items", { token: raceCustomerToken, body: { listing: raceListing.id, quantity: 1 } });
      const placed = await req("POST", "/api/orders", { token: raceCustomerToken, body: { contactPhone: "0599" } });
      return placed.body?.orders?.[0];
    };
    const moveOrder = (id, token, status) =>
      req("PATCH", `/api/orders/${id}/status`, { token, body: { status } });
    // "pending/customer,accepted/seller" — easy to compare in one go.
    const historyOf = (order) => (order?.statusHistory || []).map((h) => `${h.status}/${h.by}`).join(",");

    let histOrder = await historyCheckout();
    check("checkout: a new order starts with one entry, pending by the customer", historyOf(histOrder) === "pending/customer");
    check("...with a real time on it", !Number.isNaN(Date.parse(histOrder?.statusHistory?.[0]?.at)));
    check("...and nobody has cancelled it (cancelledBy null)", histOrder?.cancelledBy === null);

    r = await moveOrder(histOrder._id, raceSellerToken, "accepted");
    check("a move's reply already shows the new entry", historyOf(r.body?.order) === "pending/customer,accepted/seller");
    await moveOrder(histOrder._id, adminToken, "ready");
    r = await moveOrder(histOrder._id, raceSellerToken, "completed");
    check(
      "walked to completed: every step in order, with the right role (an admin step says admin)",
      historyOf(r.body?.order) === "pending/customer,accepted/seller,ready/admin,completed/seller"
    );
    const stepTimes = (r.body?.order?.statusHistory || []).map((h) => Date.parse(h.at));
    check(
      "...and the times never go backwards",
      stepTimes.length === 4 && stepTimes.every((t, i) => i === 0 || t >= stepTimes[i - 1])
    );
    check("...a completed order has cancelledBy null", r.body?.order?.cancelledBy === null);

    // A refused move must leave no trace.
    r = await moveOrder(histOrder._id, raceSellerToken, "pending");
    check("a refused move (409)...", r.status === 409);
    let storedHistOrder = await Order.findById(histOrder._id);
    check("...adds no history entry", storedHistOrder.statusHistory?.length === 4);

    // Who cancelled: each of the three people who can.
    histOrder = await historyCheckout();
    r = await req("PATCH", `/api/orders/${histOrder._id}/status`, {
      token: raceCustomerToken,
      body: { status: "cancelled", cancelReason: "changed my mind" },
    });
    check("the customer cancels → cancelledBy customer", r.body?.order?.cancelledBy === "customer");
    check("...and the last entry says the same", historyOf(r.body?.order) === "pending/customer,cancelled/customer");

    histOrder = await historyCheckout();
    r = await moveOrder(histOrder._id, raceCustomerToken, "accepted");
    check("a forbidden move (403)...", r.status === 403);
    storedHistOrder = await Order.findById(histOrder._id);
    check("...adds no history entry either", storedHistOrder.statusHistory?.length === 1);
    await moveOrder(histOrder._id, raceSellerToken, "accepted");
    r = await moveOrder(histOrder._id, raceSellerToken, "cancelled");
    check(
      "the shop cancels (even after accepting) → cancelledBy seller",
      r.body?.order?.status === "cancelled" && r.body?.order?.cancelledBy === "seller"
    );

    histOrder = await historyCheckout();
    r = await moveOrder(histOrder._id, adminToken, "cancelled");
    check("an admin cancels → cancelledBy admin", r.body?.order?.cancelledBy === "admin");

    // The read endpoints carry the new fields, for the customer and the shop.
    r = await req("GET", `/api/orders/${histOrder._id}`, { token: raceCustomerToken });
    check(
      "GET /api/orders/:id shows the history and who cancelled",
      historyOf(r.body?.order) === "pending/customer,cancelled/admin" && r.body?.order?.cancelledBy === "admin"
    );
    r = await req("GET", "/api/orders/incoming", { token: raceSellerToken });
    check(
      "the seller's inbox shows the history too",
      r.body?.orders?.length > 0 && r.body.orders.every((o) => Array.isArray(o.statusHistory))
    );

    // An order saved before this step has neither field stored. It must still
    // read cleanly: an empty history and an unknown (null) canceller. A raw
    // insert skips Mongoose, so nothing fills them in on the way to the database.
    const oldOrder = await Order.collection.insertOne({
      customer: raceCustomer._id,
      shop: raceShop._id,
      items: [raceLine],
      subtotal: 12,
      total: 12,
      contactPhone: "0599",
      status: "cancelled",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    r = await req("GET", `/api/orders/${oldOrder.insertedId}`, { token: raceCustomerToken });
    check(
      "an order from before this step reads with statusHistory []",
      r.status === 200 && Array.isArray(r.body?.order?.statusHistory) && r.body.order.statusHistory.length === 0
    );
    check("...and cancelledBy null (we don't know who cancelled it)", r.body?.order?.cancelledBy === null);

    // ============ Order buttons: nextActions ============
    // Step 19.3. Every order in every order reply lists the moves THIS viewer may
    // make right now, worked out from the same TRANSITIONS table that
    // PATCH /status obeys. The apps draw exactly these buttons, so they can
    // never show one that fails.
    console.log("\nOrder buttons: nextActions on every order reply");

    const orderQueries = require("../utils/orderQueries");
    const actionsFor = (status, actorRole, deliveryMethod = "pickup") =>
      typeof orderQueries.nextActions === "function"
        ? orderQueries.nextActions({ status, actorRole, deliveryMethod }).join(",")
        : "(missing)";
    check("pending, customer → cancelled", actionsFor("pending", "customer") === "cancelled");
    check("pending, seller → accepted, cancelled", actionsFor("pending", "seller") === "accepted,cancelled");
    check("pending, admin → the same as the seller", actionsFor("pending", "admin") === "accepted,cancelled");
    check("accepted, customer → nothing (they phone the shop)", actionsFor("accepted", "customer") === "");
    check("accepted, seller → ready, cancelled", actionsFor("accepted", "seller") === "ready,cancelled");
    check(
      "ready pickup, seller → completed, cancelled (no delivering)",
      actionsFor("ready", "seller", "pickup") === "completed,cancelled"
    );
    check(
      "ready delivery, seller → delivering first",
      actionsFor("ready", "seller", "delivery") === "delivering,completed,cancelled"
    );
    check("delivering, seller → completed, cancelled", actionsFor("delivering", "seller", "delivery") === "completed,cancelled");
    check(
      "completed and cancelled → nothing, for anyone",
      ["customer", "seller", "admin"].every((role) => actionsFor("completed", role) === "" && actionsFor("cancelled", role) === "")
    );

    // Over HTTP: every endpoint that returns orders carries them.
    let btnOrder = await historyCheckout();
    check("checkout reply: the customer may only cancel", btnOrder?.nextActions?.join() === "cancelled");

    r = await req("GET", "/api/orders", { token: raceCustomerToken });
    check(
      "my orders list: the same",
      r.body?.orders?.find((o) => o._id === btnOrder?._id)?.nextActions?.join() === "cancelled"
    );
    check(
      "...and every order in the list has a nextActions array",
      r.body?.orders?.length > 0 && r.body.orders.every((o) => Array.isArray(o.nextActions))
    );

    r = await req("GET", "/api/orders/incoming", { token: raceSellerToken });
    check(
      "the seller's inbox: accept or cancel",
      r.body?.orders?.find((o) => o._id === btnOrder?._id)?.nextActions?.join() === "accepted,cancelled"
    );
    r = await req("GET", `/api/orders/incoming?shop=${raceShop._id}`, { token: adminToken });
    check(
      "an admin's inbox: the same moves as the seller",
      r.body?.orders?.find((o) => o._id === btnOrder?._id)?.nextActions?.join() === "accepted,cancelled"
    );

    r = await moveOrder(btnOrder?._id, raceSellerToken, "accepted");
    check("a move's reply shows the mover's NEXT buttons", r.body?.order?.nextActions?.join() === "ready,cancelled");

    r = await req("GET", `/api/orders/${btnOrder?._id}`, { token: raceCustomerToken });
    check(
      "GET /:id as the customer of an accepted order → no buttons",
      Array.isArray(r.body?.order?.nextActions) && r.body.order.nextActions.length === 0
    );
    r = await req("GET", `/api/orders/${btnOrder?._id}`, { token: raceSellerToken });
    check("GET /:id as the seller → ready, cancelled", r.body?.order?.nextActions?.join() === "ready,cancelled");

    // A delivery order shows the extra step. Made directly, because raceShop has
    // no delivery zones.
    const deliveryBtnOrder = await Order.create({
      customer: raceCustomer._id,
      shop: raceShop._id,
      items: [raceLine],
      subtotal: 12,
      total: 12,
      contactPhone: "0599",
      status: "ready",
      deliveryMethod: "delivery",
    });
    r = await req("GET", `/api/orders/${deliveryBtnOrder._id}`, { token: raceSellerToken });
    check(
      "a ready DELIVERY order → delivering, completed, cancelled",
      r.body?.order?.nextActions?.join() === "delivering,completed,cancelled"
    );

    // The promise to the apps: every button shown really works. From a fresh
    // order, press the FIRST button each time until none are left.
    btnOrder = await historyCheckout();
    const walked = ["pending"];
    let current = (await req("GET", `/api/orders/${btnOrder?._id}`, { token: raceSellerToken })).body?.order;
    let everyPressWorked = true;
    for (let i = 0; i < 6 && current?.nextActions?.length; i++) {
      const pressed = await moveOrder(btnOrder._id, raceSellerToken, current.nextActions[0]);
      if (pressed.status !== 200) everyPressWorked = false;
      current = pressed.body?.order;
      walked.push(current?.status);
    }
    check("pressing the first button each time: every press works", everyPressWorked && walked.length > 1);
    check("...walking pending → accepted → ready → completed", walked.join(",") === "pending,accepted,ready,completed");
    check("...and ending with no buttons left", Array.isArray(current?.nextActions) && current.nextActions.length === 0);

    // Nothing else in the reply changed: the same keys as before, plus one.
    const plainOrder = JSON.parse(JSON.stringify(await orderQueries.getPopulatedOrder(btnOrder?._id)));
    r = await req("GET", `/api/orders/${btnOrder?._id}`, { token: raceSellerToken });
    const replyKeys = Object.keys(r.body?.order || {}).filter((k) => k !== "nextActions").sort().join();
    check(
      "the reply is the old shape plus nextActions, nothing else changed",
      replyKeys === Object.keys(plainOrder).sort().join() && "nextActions" in (r.body?.order || {})
    );

    // ============ Review gate: only after a real order ============
    // Step 19.4. A customer may write a review for a shop only after an order
    // there was COMPLETED, or CANCELLED BY THE SHOP (a real experience worth
    // telling others about). An order they cancelled themselves doesn't count:
    // otherwise anyone could place and cancel an order just to unlock a review.
    console.log("\nReview gate: only after a real order");

    const gateCustomer = await User.create({ name: "Gate Customer", email: "gate@test.com", passwordHash: "x", role: "customer" });
    const gateCustomer2 = await User.create({ name: "Gate Customer Two", email: "gate2@test.com", passwordHash: "x", role: "customer" });
    const gateToken = tokenFor(gateCustomer);
    const gate2Token = tokenFor(gateCustomer2);
    const gateShop = await Shop.create({ owner: raceSeller._id, name: "Gate Shop", phone: "93" });
    const gateClosedShop = await Shop.create({ owner: raceSeller._id, name: "Gate Closed", phone: "94", isActive: false });
    const gateListing = await Listing.create({ shop: gateShop._id, product: raceProduct._id, price: 15 });

    const gateCheckout = async (token, listing) => {
      await req("POST", "/api/cart/items", { token, body: { listing: listing.id, quantity: 1 } });
      const placed = await req("POST", "/api/orders", { token, body: { contactPhone: "0599" } });
      return placed.body?.orders?.[0];
    };
    const postGateReview = (token, shop, body = { rating: 4, comment: "Fair prices" }) =>
      req("POST", `/api/shops/${shop._id}/reviews`, { token, body });
    const myGateReview = (token, shopId) => req("GET", `/api/shops/${shopId}/reviews/mine`, { token });
    const isRefused = (res) => res.status === 403 && res.body?.code === "review_not_allowed";

    r = await postGateReview(gateToken, gateShop);
    check("no order at this shop → 403 review_not_allowed", isRefused(r));
    check(
      "...explaining what unlocks it",
      r.body?.error === "You can review a shop after an order there is completed, or cancelled by the shop"
    );
    r = await myGateReview(gateToken, gateShop._id);
    check("GET .../reviews/mine → not eligible, no review yet", r.status === 200 && r.body?.eligible === false && r.body?.review === null);

    // The body is still checked first: a bad rating is a 400, whoever sends it.
    r = await postGateReview(gateToken, gateShop, { rating: 9 });
    check("a bad rating is still a 400 (checked before the gate)", r.status === 400);

    let gateOrder = await gateCheckout(gateToken, gateListing);
    r = await postGateReview(gateToken, gateShop);
    check("a PENDING order doesn't unlock it", isRefused(r));

    await req("PATCH", `/api/orders/${gateOrder?._id}/status`, { token: gateToken, body: { status: "cancelled" } });
    r = await postGateReview(gateToken, gateShop);
    check("an order the CUSTOMER cancelled doesn't unlock it", isRefused(r));

    gateOrder = await gateCheckout(gateToken, gateListing);
    await moveOrder(gateOrder?._id, adminToken, "cancelled");
    r = await postGateReview(gateToken, gateShop);
    check("an order an ADMIN cancelled doesn't unlock it", isRefused(r));

    // Cancelled before Step 19.2: nobody knows who cancelled it (null).
    await Order.collection.insertOne({
      customer: gateCustomer._id,
      shop: gateShop._id,
      items: [raceLine],
      subtotal: 12,
      total: 12,
      contactPhone: "0599",
      status: "cancelled",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    r = await postGateReview(gateToken, gateShop);
    check("an old cancelled order (who cancelled is unknown) doesn't unlock it", isRefused(r));

    // A completed order at ANOTHER shop unlocks that shop, not this one.
    gateOrder = await gateCheckout(gateToken, raceListing);
    for (const step of ["accepted", "ready", "completed"]) await moveOrder(gateOrder?._id, raceSellerToken, step);
    r = await postGateReview(gateToken, gateShop);
    check("a completed order at a DIFFERENT shop doesn't unlock this one", isRefused(r));
    r = await myGateReview(gateToken, gateShop._id);
    check("...and /mine still says not eligible", r.body?.eligible === false);

    // The shop cancels: a real experience, so it counts.
    gateOrder = await gateCheckout(gateToken, gateListing);
    await moveOrder(gateOrder?._id, raceSellerToken, "accepted");
    await moveOrder(gateOrder?._id, raceSellerToken, "cancelled");
    r = await myGateReview(gateToken, gateShop._id);
    check("after the SHOP cancelled an order → /mine says eligible", r.body?.eligible === true && r.body?.review === null);
    r = await postGateReview(gateToken, gateShop, { rating: 1, comment: "Accepted, then said sold out" });
    check("...and the review is accepted → 201", r.status === 201 && r.body?.review?.rating === 1);
    const gateReviewId = r.body?.review?._id;

    r = await myGateReview(gateToken, gateShop._id);
    check(
      "/mine now returns MY review (with my name, no email)",
      r.body?.review?._id === gateReviewId && r.body?.review?.author?.name === "Gate Customer" && r.body?.review?.author?.email === undefined
    );
    r = await req("PATCH", `/api/reviews/${gateReviewId}`, { token: gateToken, body: { rating: 2 } });
    check("editing my review still works as before → 200", r.status === 200 && r.body?.review?.rating === 2);
    r = await postGateReview(gateToken, gateShop);
    check("a second review on the same shop → still 409", r.status === 409);

    // A completed order counts too.
    gateOrder = await gateCheckout(gate2Token, gateListing);
    for (const step of ["accepted", "ready", "completed"]) await moveOrder(gateOrder?._id, raceSellerToken, step);
    r = await postGateReview(gate2Token, gateShop, { rating: 5 });
    check("after a COMPLETED order → 201", r.status === 201);

    // A review written before the gate existed stays, and can still be edited.
    const oldReview = await Review.create({ author: gateCustomer2._id, shop: raceShop._id, rating: 3 });
    r = await req("PATCH", `/api/reviews/${oldReview._id}`, { token: gate2Token, body: { rating: 4 } });
    check("a review from before the gate can still be edited (the gate is for NEW reviews)", r.status === 200);

    // Who may ask /mine, and about what.
    r = await req("GET", `/api/shops/${gateShop._id}/reviews/mine`);
    check("/mine with no token → 401", r.status === 401);
    r = await myGateReview(raceSellerToken, gateShop._id);
    check("/mine as a seller → 403 (customers only)", r.status === 403);
    r = await myGateReview(adminToken, gateShop._id);
    check("/mine as an admin → 403", r.status === 403);
    r = await myGateReview(gateToken, "abc");
    check("/mine with a bad shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await myGateReview(gateToken, FAKE_ID);
    check("/mine for an unknown shop → 404", r.status === 404);
    r = await myGateReview(gateToken, gateClosedShop._id);
    check("/mine for a closed shop → 404 (same as writing one)", r.status === 404);

    // The public list is unchanged: still open to everyone.
    r = await req("GET", `/api/shops/${gateShop._id}/reviews`);
    check("the public review list still works, no token needed", r.status === 200 && r.body?.total === 2);

    // ============ Shop replies to reviews ============
    // Step 19.5. The owner of the reviewed shop may answer a review once, in
    // public ("Sorry, our supplier was late"). They can edit or remove it; an
    // admin may remove it (moderation) but never write one, because that would
    // be speaking for the shop. The review's author is told on the FIRST reply.
    console.log("\nShop replies to reviews");

    const replyStranger = await User.create({ name: "Reply Stranger", email: "replystranger@test.com", passwordHash: "x", role: "seller" });
    const replyStrangerToken = tokenFor(replyStranger);
    const gate2ReviewId = String((await Review.findOne({ author: gateCustomer2._id, shop: gateShop._id }))?._id);
    const replyUrl = (id) => `/api/reviews/${id}/reply`;
    const putReply = (id, token, text) => req("PATCH", replyUrl(id), { token, body: { text } });
    const replyNotices = (userId) => Notification.countDocuments({ recipient: userId, event: "review_reply" });

    r = await req("PATCH", replyUrl(gateReviewId), { body: { text: "Hi" } });
    check("no token → 401", r.status === 401);
    r = await putReply(gateReviewId, gateToken, "I reply to myself");
    check("a customer → 403 (only the shop replies)", r.status === 403);
    r = await putReply(gateReviewId, adminToken, "Admin speaking for the shop");
    check("an admin → 403 (an admin never speaks for a shop)", r.status === 403);
    r = await putReply(gateReviewId, replyStrangerToken, "Not my shop");
    check("a seller who doesn't own this shop → 403", r.status === 403 && r.body?.error === "Forbidden");
    r = await putReply("abc", raceSellerToken, "Hi");
    check("a bad review id → 400", r.status === 400 && r.body?.error === "Invalid review id");
    r = await putReply(FAKE_ID, raceSellerToken, "Hi");
    check("an unknown review → 404", r.status === 404 && r.body?.error === "Review not found");
    r = await req("PATCH", replyUrl(gateReviewId), { token: raceSellerToken, body: {} });
    check("no text → 400", r.status === 400);
    r = await putReply(gateReviewId, raceSellerToken, "    ");
    check("only spaces → 400", r.status === 400 && r.body?.error === "Reply text is required");
    r = await putReply(gateReviewId, raceSellerToken, "x".repeat(1001));
    check("more than 1000 characters → 400", r.status === 400 && r.body?.error === "A reply can be at most 1000 characters");
    check("...and none of those wrote anything", (await Review.findById(gateReviewId))?.reply == null);

    const reviewBefore = await Review.findById(gateReviewId);
    const ratingBefore = (await Shop.findById(gateShop._id)).ratingAvg;
    r = await putReply(gateReviewId, raceSellerToken, "  Sorry, our supplier was late that week.  ");
    const firstReply = r.body?.review?.reply;
    check("the shop's owner replies → 200", r.status === 200 && firstReply?.text === "Sorry, our supplier was late that week.");
    check("...with the time it was written", !Number.isNaN(Date.parse(firstReply?.createdAt)) && firstReply?.createdAt === firstReply?.updatedAt);
    check(
      "...the reply shows the author's name only (no email)",
      r.body?.review?.author?.name === "Gate Customer" && r.body?.review?.author?.email === undefined
    );
    const reviewAfter = await Review.findById(gateReviewId);
    check(
      "...and doesn't make the customer's review look edited (its updatedAt is unchanged)",
      reviewAfter.updatedAt.getTime() === reviewBefore.updatedAt.getTime()
    );
    check("...or change the shop's rating", (await Shop.findById(gateShop._id)).ratingAvg === ratingBefore);
    check("the review's author is notified once", (await replyNotices(gateCustomer._id)) === 1);
    const replyNotice = await Notification.findOne({ recipient: gateCustomer._id, event: "review_reply" });
    check(
      "...an alert linking the shop, in both languages",
      replyNotice?.type === "alert" &&
        String(replyNotice?.link?.shop) === String(gateShop._id) &&
        replyNotice?.body === "Gate Shop replied to your review." &&
        replyNotice?.bodyAr === "ردّ Gate Shop على تقييمك."
    );

    r = await putReply(gateReviewId, raceSellerToken, "Sorry again. It's fixed now.");
    check("the owner edits the reply → 200, new text", r.status === 200 && r.body?.review?.reply?.text === "Sorry again. It's fixed now.");
    check(
      "...keeps when it was first written, and moves updatedAt",
      r.body?.review?.reply?.createdAt === firstReply?.createdAt &&
        Date.parse(r.body?.review?.reply?.updatedAt) >= Date.parse(firstReply?.createdAt)
    );
    check("...and does NOT notify again", (await replyNotices(gateCustomer._id)) === 1);

    // Where the reply shows up.
    r = await req("GET", `/api/shops/${gateShop._id}/reviews`);
    const listedReview = r.body?.reviews?.find((x) => x._id === gateReviewId);
    check("the public review list shows the reply", listedReview?.reply?.text === "Sorry again. It's fixed now.");
    check(
      "...and a review with no reply shows reply: null",
      r.body?.reviews?.find((x) => x._id === gate2ReviewId)?.reply === null
    );
    r = await myGateReview(gateToken, gateShop._id);
    check("the customer's /mine shows it too", r.body?.review?.reply?.text === "Sorry again. It's fixed now.");
    r = await req("GET", `/api/admin/reviews?shop=${gateShop._id}`, { token: adminToken });
    check("so does the admin review list", r.body?.reviews?.some((x) => x.reply?.text === "Sorry again. It's fixed now."));

    // The customer edits their review: the reply stays, and can't be forged.
    r = await req("PATCH", `/api/reviews/${gateReviewId}`, {
      token: gateToken,
      body: { rating: 3, reply: { text: "Fake reply from the customer" } },
    });
    check(
      "the author edits their review → the shop's reply stays, untouched",
      r.status === 200 && r.body?.review?.rating === 3 && r.body?.review?.reply?.text === "Sorry again. It's fixed now."
    );

    // A muted customer still gets the reply, just not the alert.
    await req("PATCH", "/api/auth/me", { token: gate2Token, body: { notificationPrefs: { alerts: false } } });
    r = await putReply(gate2ReviewId, raceSellerToken, "Thank you!");
    check("replying to someone who muted alerts → 200", r.status === 200);
    check("...but no alert for them", (await replyNotices(gateCustomer2._id)) === 0);

    // An admin locked the shop: no new words from it until it's unlocked.
    await req("PATCH", `/api/admin/shops/${gateShop._id}/lock`, { token: adminToken, body: { locked: true, reason: "Reply check" } });
    r = await putReply(gateReviewId, raceSellerToken, "Written while locked");
    check(
      "the shop is locked → 403 shop_locked, with the admin's reason",
      r.status === 403 && r.body?.code === "shop_locked" && r.body?.error === "This shop was closed by an admin: Reply check"
    );

    // Removing a reply.
    r = await req("DELETE", replyUrl(gateReviewId), { token: gateToken });
    check("DELETE: a customer → 403", r.status === 403);
    r = await req("DELETE", replyUrl(gateReviewId), { token: replyStrangerToken });
    check("DELETE: another seller → 403", r.status === 403);
    r = await req("DELETE", replyUrl(gateReviewId), { token: raceSellerToken });
    check(
      "DELETE: the owner may remove their own words even while locked → 200, reply null",
      r.status === 200 && r.body?.review?.reply === null && r.body?.review?.rating === 3
    );
    await req("PATCH", `/api/admin/shops/${gateShop._id}/lock`, { token: adminToken, body: { locked: false } });

    r = await req("DELETE", replyUrl(gate2ReviewId), { token: adminToken });
    check("DELETE: an admin may remove any reply (moderation) → 200", r.status === 200 && r.body?.review?.reply === null);
    r = await req("DELETE", replyUrl(gate2ReviewId), { token: adminToken });
    check("DELETE again, nothing left to remove → still 200", r.status === 200 && r.body?.review?.reply === null);
    r = await req("DELETE", replyUrl("abc"), { token: adminToken });
    check("DELETE: a bad review id → 400", r.status === 400);
    r = await req("DELETE", replyUrl(FAKE_ID), { token: adminToken });
    check("DELETE: an unknown review → 404", r.status === 404);

    r = await putReply(gateReviewId, raceSellerToken, "We'd love to see you again.");
    check("after removing it, the owner may reply again → 200", r.status === 200 && r.body?.review?.reply?.text === "We'd love to see you again.");

    // ============ Search: products match their description and category ============
    // Step 19.6. Typing a category's name ("Lights", "إضاءة") should find the
    // products IN that category, and a word from a product's description should
    // find it too. Both product searches (the global one and
    // /api/products/search) use the same filter, so they always agree.
    // Made-up names, so nothing else in this file can match and counts are exact.
    console.log("\nSearch: products match their description and category");

    const qCat = await Category.create({ name: "Qlights", nameAr: "إضاءة زرقاء", slug: "qlights" });
    const qHiddenCat = await Category.create({ name: "Qretired", nameAr: "قديم قيو", slug: "qretired", isActive: false });
    const qLamp = await Product.create({ name: "Desk Lamp Q", nameAr: "مصباح مكتب", category: qCat._id });
    const qBulb = await Product.create({ name: "Bulb Pack Q", nameAr: "علبة لمبات", category: qCat._id });
    const qHiddenProduct = await Product.create({ name: "Cable Q", nameAr: "كابل", category: qCat._id, isActive: false });
    const qGlow = await Product.create({
      name: "Night Light Q",
      nameAr: "ضوء ليلي",
      description: "Soft qglow for children's rooms",
      category: category._id,
    });
    const qRadio = await Product.create({ name: "Old Radio Q", nameAr: "راديو", category: qHiddenCat._id });

    const idsOf = (items) => (items || []).map((p) => String(p._id)).sort().join();
    const expectIds = (...docs) => docs.map((d) => String(d._id)).sort().join();
    const globalProducts = (q) => req("GET", `/api/search?type=products&q=${encodeURIComponent(q)}`);
    const catalogSearch = (q, extra = "") => req("GET", `/api/products/search?q=${encodeURIComponent(q)}${extra}`);

    r = await globalProducts("qglow");
    check("a word only in the DESCRIPTION finds the product (global search)", idsOf(r.body?.results) === expectIds(qGlow));
    r = await catalogSearch("qglow");
    check("...and in /api/products/search", idsOf(r.body?.products) === expectIds(qGlow) && r.body?.total === 1);

    r = await globalProducts("qlights");
    check(
      "a CATEGORY name finds the products in it (global search)",
      idsOf(r.body?.results) === expectIds(qLamp, qBulb) && r.body?.total === 2
    );
    r = await catalogSearch("Qlights");
    check("...and in /api/products/search", idsOf(r.body?.products) === expectIds(qLamp, qBulb) && r.body?.total === 2);
    check("...but never a product an admin hid", !idsOf(r.body?.products).includes(String(qHiddenProduct._id)));

    r = await globalProducts("اضاءة زرقاء");
    check(
      "the Arabic category name works too, even typed without the hamza",
      idsOf(r.body?.results) === expectIds(qLamp, qBulb)
    );

    r = await globalProducts("qretired");
    check("a HIDDEN category's name finds nothing through it", r.body?.total === 0);

    r = await catalogSearch("qlights", `&category=${category._id}`);
    check("?category= still narrows the search (Qlights products aren't in Grocery) → 0", r.body?.total === 0);
    r = await catalogSearch("qlights", `&category=${qCat._id}`);
    check("...and the right ?category= keeps them", r.body?.total === 2);

    r = await catalogSearch("desk lamp q");
    check("the product's own name still works", idsOf(r.body?.products) === expectIds(qLamp));

    r = await req("GET", `/api/search?q=${encodeURIComponent("qlights")}`);
    check(
      "the dropdown shows the category AND its products",
      r.body?.counts?.categories === 1 && r.body.categories?.[0]?.name === "Qlights" && r.body.counts.products === 2
    );
    check("(setup) the radio in the hidden category exists", !!qRadio);

    // ============ Search: shops match category, what they sell, owner, area ============
    // Step 19.7. Typing "electronics" should also find the SHOPS for it: those
    // filed under that category, and those that sell a product in it. A shop is
    // also found by its owner's name, and by its area typed in Arabic (the Area
    // list knows both names, so "الرمال" reaches a shop whose area says "Rimal").
    console.log("\nSearch: shops match category, what they sell, owner, area");

    const zOwner = await User.create({ name: "Zaid Qowner", email: "zowner@test.com", passwordHash: "x", role: "seller" });
    const zCatShop = await Shop.create({ owner: raceSeller._id, name: "Corner Store Z", phone: "95", category: qCat._id });
    const zSellerShop = await Shop.create({ owner: raceSeller._id, name: "Family Market Z", phone: "96", category: category._id });
    await Listing.create({ shop: zSellerShop._id, product: qLamp._id, price: 20 });
    const zHiddenOnlyShop = await Shop.create({ owner: raceSeller._id, name: "Cable Corner Z", phone: "97" });
    await Listing.create({ shop: zHiddenOnlyShop._id, product: qHiddenProduct._id, price: 5 });
    const zClosedShop = await Shop.create({ owner: raceSeller._id, name: "Shut Store Z", phone: "98", category: qCat._id, isActive: false });
    const zRetiredCatShop = await Shop.create({ owner: raceSeller._id, name: "Old Things Z", phone: "99", category: qHiddenCat._id });
    const zOwnerShop = await Shop.create({ owner: zOwner._id, name: "Plain Shop Z", phone: "100" });
    await Area.create({ name: "Qbay", nameAr: "شاطئ قيو", slug: "qbay" });
    const zBayShop = await Shop.create({ owner: raceSeller._id, name: "Seaside Z", phone: "101", area: "Al-Qbay" });

    const globalShops = (q) => req("GET", `/api/search?type=shops&q=${encodeURIComponent(q)}`);

    r = await globalShops("qlights");
    check(
      "a CATEGORY name finds the shop filed under it AND the shop that sells a product in it",
      idsOf(r.body?.results) === expectIds(zCatShop, zSellerShop) && r.body?.total === 2
    );
    check(
      "...but not a shop whose only product in it is hidden, nor a closed shop",
      !idsOf(r.body?.results).includes(String(zHiddenOnlyShop._id)) && !idsOf(r.body?.results).includes(String(zClosedShop._id))
    );
    r = await globalShops("اضاءة زرقاء");
    check("the Arabic category name finds the same shops", idsOf(r.body?.results) === expectIds(zCatShop, zSellerShop));

    r = await globalShops("qretired");
    check("a HIDDEN category's name finds no shops through it", r.body?.total === 0);

    r = await globalShops("qowner");
    check("the OWNER's name finds their shop", idsOf(r.body?.results) === expectIds(zOwnerShop));
    check("...without revealing who the owner is (no owner field)", r.body?.results?.every((s) => !("owner" in s)));

    r = await globalShops("شاطي قيو");
    check(
      "an area's ARABIC name (typed without the hamza) finds a shop whose area is written in English",
      idsOf(r.body?.results) === expectIds(zBayShop)
    );
    r = await globalShops("qbay");
    check("...and the English area name still finds it directly", idsOf(r.body?.results) === expectIds(zBayShop));

    r = await req("GET", `/api/search?q=${encodeURIComponent("qlights")}`);
    check(
      "the dropdown: 1 category, its 2 products and its 2 shops",
      r.body?.counts?.categories === 1 && r.body?.counts?.products === 2 && r.body?.counts?.shops === 2
    );
    check("(setup) the shop in the hidden category exists", !!zRetiredCatShop);

    // ============ Search: best match first ============
    // Step 19.8. Now that more fields match, results are ranked. Points, added
    // up: products → name 3, category 2, description 1. Shops → name 4,
    // category or sells-in-it 3, area 2, owner 2, description 1. Ties keep the
    // old order (products: A→Z in the global search, newest in
    // /api/products/search; shops: best-rated).
    console.log("\nSearch: best match first");

    const rankCat = await Category.create({ name: "Qrank Home", nameAr: "منزل قيو", slug: "qrank-home" });
    // Created in this order on purpose, so "newest first" is NOT the ranked order.
    const pNameAndDesc = await Product.create({ name: "Qrank Teapot", nameAr: "إبريق", description: "The qrank style", category: category._id }); // 3 + 1
    const pName = await Product.create({ name: "Qrank Kettle", nameAr: "غلاية", category: category._id }); // 3
    const pCat = await Product.create({ name: "Plain Kettle R", nameAr: "غلاية عادية", category: rankCat._id }); // 2
    const pDesc = await Product.create({ name: "Steel Kettle R", nameAr: "غلاية حديد", description: "the qrank original", category: category._id }); // 1
    const namesOf = (items) => (items || []).map((x) => x.name).join(" | ");

    r = await globalProducts("qrank");
    check(
      "global search: name+description, then name, then category, then description",
      namesOf(r.body?.results) === "Qrank Teapot | Qrank Kettle | Plain Kettle R | Steel Kettle R" && r.body?.total === 4
    );
    check("...and the score itself is never sent", r.body?.results?.every((x) => !("_score" in x) && !("score" in x)));
    r = await catalogSearch("qrank");
    check(
      "/api/products/search: best match is the default when there are search words",
      namesOf(r.body?.products) === "Qrank Teapot | Qrank Kettle | Plain Kettle R | Steel Kettle R" && r.body?.total === 4
    );
    r = await catalogSearch("qrank", "&sort=relevance");
    check("...?sort=relevance asks for the same order", namesOf(r.body?.products) === "Qrank Teapot | Qrank Kettle | Plain Kettle R | Steel Kettle R");
    r = await catalogSearch("qrank", "&sort=newest");
    check(
      "...an explicit ?sort=newest still wins",
      namesOf(r.body?.products) === "Steel Kettle R | Plain Kettle R | Qrank Kettle | Qrank Teapot"
    );
    r = await catalogSearch("qrank", "&sort=name");
    check(
      "...and so does ?sort=name",
      namesOf(r.body?.products) === "Plain Kettle R | Qrank Kettle | Qrank Teapot | Steel Kettle R"
    );
    r = await catalogSearch("qrank", `&category=${rankCat._id}`);
    check(
      "?category= still narrows a ranked search (the id must reach the database as a real id)",
      namesOf(r.body?.products) === "Plain Kettle R" && r.body?.total === 1
    );
    r = await catalogSearch("qrank", "&limit=2&page=2");
    check("paging a ranked search: page 2 holds ranks 3 and 4", namesOf(r.body?.products) === "Plain Kettle R | Steel Kettle R" && r.body?.total === 4);

    // Ties keep each search's old order, and paging through them never repeats.
    await Product.create({ name: "Qtie Charlie", nameAr: "تعادل ج", category: category._id });
    await Product.create({ name: "Qtie Alpha", nameAr: "تعادل أ", category: category._id });
    await Product.create({ name: "Qtie Bravo", nameAr: "تعادل ب", category: category._id });
    r = await globalProducts("qtie");
    check("equal scores: the global search keeps A→Z", namesOf(r.body?.results) === "Qtie Alpha | Qtie Bravo | Qtie Charlie");
    r = await catalogSearch("qtie");
    check("equal scores: /api/products/search keeps newest first", namesOf(r.body?.products) === "Qtie Bravo | Qtie Alpha | Qtie Charlie");
    const tiePages = [];
    for (let page = 1; page <= 3; page++) {
      tiePages.push(namesOf((await req("GET", `/api/search?type=products&q=qtie&limit=1&page=${page}`)).body?.results));
    }
    check("paging one at a time through the ties: each exactly once", tiePages.join(" | ") === "Qtie Alpha | Qtie Bravo | Qtie Charlie");

    // Shops. The best-RATED shop matches only by description, so it must still
    // come last: a better match beats a better rating.
    const rankOwner = await User.create({ name: "Qrank Owner", email: "qrankowner@test.com", passwordHash: "x", role: "seller" });
    await Shop.create({ owner: raceSeller._id, name: "Kettle House", phone: "110", description: "qrank fans welcome", ratingAvg: 5, ratingCount: 50 }); // 1
    await Shop.create({ owner: rankOwner._id, name: "Owner Shop R", phone: "111" }); // 2
    await Shop.create({ owner: raceSeller._id, name: "Home Corner R", phone: "112", category: rankCat._id }); // 3, rating 0
    const sSells = await Shop.create({ owner: raceSeller._id, name: "Family Shop R", phone: "113", ratingAvg: 4.5, ratingCount: 3 }); // 3, rating 4.5
    await Listing.create({ shop: sSells._id, product: pCat._id, price: 30 });
    await Shop.create({ owner: raceSeller._id, name: "Qrank Store", phone: "114" }); // 4

    r = await globalShops("qrank");
    check(
      "shops: name, then category/sells-in-it (better rated first), then owner, then description",
      namesOf(r.body?.results) === "Qrank Store | Family Shop R | Home Corner R | Owner Shop R | Kettle House" &&
        r.body?.total === 5
    );
    check("...and still only public fields (no owner, no score)", r.body?.results?.every((s) => !("owner" in s) && !("_score" in s)));

    r = await req("GET", `/api/search?q=qrank`);
    check(
      "the dropdown leads with the best match in each group",
      r.body?.products?.[0]?.name === "Qrank Teapot" && r.body?.shops?.[0]?.name === "Qrank Store"
    );
    check("(setup) the ranked products exist", !!(pNameAndDesc && pName && pCat && pDesc));

    // ============ Search: several words, in any order ============
    // Step 19.9. The text is split into words (at most 5). A result must match
    // EVERY word, but each word may match a different field, in any order.
    // With 2+ words, a name holding the whole phrase gets bonus points, so
    // typing a name exactly still puts that item first.
    console.log("\nSearch: several words, in any order");

    await Product.create({ name: "Water Bottle M", nameAr: "زجاجة ماء", category: category._id });
    await Product.create({ name: "Bottle for Water M", nameAr: "زجاجة للماء", category: category._id });
    await Product.create({ name: "Bottle Opener M", nameAr: "فتاحة", description: "Opens water and soda", category: category._id });
    await Product.create({ name: "Kids' Toy Car M", nameAr: "سيارة لعبة صغيرة", category: category._id });
    await Product.create({ name: "Qone Qtwo Qthree Qfour Qfive", nameAr: "خمسة", category: category._id });

    r = await globalProducts("bottle water");
    check(
      "words in any order: 'bottle water' finds all three bottles",
      namesOf(r.body?.results).split(" | ").sort().join(" | ") === "Bottle Opener M | Bottle for Water M | Water Bottle M"
    );
    r = await globalProducts("water bottle");
    check(
      "the exact phrase in the name ranks first (bonus), then both words in the name, then the description match",
      namesOf(r.body?.results) === "Water Bottle M | Bottle for Water M | Bottle Opener M"
    );
    r = await catalogSearch("water bottle");
    check("/api/products/search ranks them the same way", namesOf(r.body?.products) === "Water Bottle M | Bottle for Water M | Bottle Opener M");

    r = await globalProducts("kids car");
    // "Baby Wipes" matches too: its category "Baby & Kids Care" contains both
    // "kids" and "car" (each word is a "contains" match, the same reason "men"
    // finds "Women's"). Fine, as long as the real match ranks first: two name
    // matches (6 points) beat two category matches (4).
    check(
      "a skipped word: 'kids car' finds Kids' Toy Car, ranked first",
      r.body?.results?.[0]?.name === "Kids' Toy Car M" && namesOf(r.body?.results).includes("Baby Wipes")
    );
    r = await globalProducts("night children");
    check("each word may match a different field (name + description)", namesOf(r.body?.results) === "Night Light Q");
    r = await globalProducts("bottle zzznothing");
    check("EVERY word must match: one unknown word → no results", r.body?.total === 0);

    r = await globalProducts("qone qtwo qthree qfour qfive qzzz");
    check("only the first 5 words count (a 6th is ignored)", namesOf(r.body?.results) === "Qone Qtwo Qthree Qfour Qfive");
    r = await globalProducts("qone qtwo qthree qfour qzzz");
    check("...but all of those 5 must match", r.body?.total === 0);
    r = await globalProducts("bottle bottle   BOTTLE");
    check("a repeated word counts once (same results as one word)", r.body?.total === (await globalProducts("bottle")).body?.total);

    // Shops: one word for WHAT (a category), one for WHERE (an area).
    const zBayLightShop = await Shop.create({ owner: raceSeller._id, name: "Bay Lights Z", phone: "120", category: qCat._id, area: "Qbay Road" });
    r = await globalShops("qlights qbay");
    check("shops: 'qlights qbay' → the shop in Qbay that does Qlights", idsOf(r.body?.results) === expectIds(zBayLightShop));
    r = await globalShops("شاطي قيو اضاءة زرقاء");
    check(
      "the same in Arabic, area words first, typed without hamzas",
      idsOf(r.body?.results) === expectIds(zBayLightShop)
    );

    // ============ Paging when items tie on the sort order ============
    // Sorted by rating alone, every new shop ties at 0. MongoDB returns tied
    // items in no fixed order, so each page could be cut from a DIFFERENT order:
    // some items show up twice and others never. Reading every page must give
    // back every item exactly once. (Raw inserts let us set the SAME createdAt
    // on all of them, which Mongoose's timestamps wouldn't allow.)
    console.log("\nPaging: items that tie on the sort order");

    // Reads pages 1..pages of a list and returns every item id, in page order.
    async function idsFromPages(pathFor, pick, pages) {
      const ids = [];
      for (let page = 1; page <= pages; page++) {
        const res = await req("GET", pathFor(page));
        ids.push(...(pick(res.body) || []).map((x) => String(x._id)));
      }
      return ids;
    }
    const allOnce = (ids) => ids.length === 30 && new Set(ids).size === 30;
    const sameMoment = new Date();

    await Shop.collection.insertMany(
      Array.from({ length: 30 }, (_, i) => ({
        owner: new mongoose.Types.ObjectId(),
        name: `Tie Shop ${String(i + 1).padStart(2, "0")}`,
        phone: "93",
        isActive: true,
        ratingAvg: 0,
        ratingCount: 0,
        deliveryZones: [],
        createdAt: sameMoment,
        updatedAt: sameMoment,
      }))
    );
    let pagedIds = await idsFromPages((p) => `/api/search?type=shops&q=Tie%20Shop&limit=5&page=${p}`, (b) => b?.results, 6);
    check("30 shops with the same rating, 6 pages of 5 → all 30, each once", allOnce(pagedIds));

    await Product.collection.insertMany(
      Array.from({ length: 30 }, (_, i) => ({
        name: `Tie Product ${String(i + 1).padStart(2, "0")}`,
        nameAr: "منتج",
        category: category._id,
        createdAt: sameMoment,
        updatedAt: sameMoment,
      }))
    );
    pagedIds = await idsFromPages((p) => `/api/products/search?q=Tie%20Product&limit=5&page=${p}`, (b) => b?.products, 6);
    check("30 products made at the same moment, newest-first pages → all 30, each once", allOnce(pagedIds));

    await Product.collection.insertMany(
      Array.from({ length: 30 }, () => ({
        name: "Twin Kettle",
        nameAr: "غلاية",
        category: category._id,
        createdAt: sameMoment,
        updatedAt: sameMoment,
      }))
    );
    pagedIds = await idsFromPages((p) => `/api/search?type=products&q=Twin%20Kettle&limit=5&page=${p}`, (b) => b?.results, 6);
    check("30 products with the same name, A→Z pages → all 30, each once", allOnce(pagedIds));

    // ============ Arabic search: spelling variants ============
    // People rarely type the hamza, often write ه for ة and ي for ى, and
    // sometimes add vowel marks. A search must find the product either way, in
    // BOTH directions: what's typed may have the mark and the name not, or the
    // other way round.
    console.log("\nArabic search: spelling variants");

    await Product.create({ name: "Variant Bag", nameAr: "حقيبة أطفال", category: category._id });
    await Product.create({ name: "Variant Honey", nameAr: "عسلٌ جبليٌّ", category: category._id }); // stored WITH vowel marks
    await Product.create({ name: "Variant Tools", nameAr: "ادوات الرسم", category: category._id }); // stored WITHOUT the hamza
    await Product.create({ name: "Variant Sweets", nameAr: "حلوى العيد", category: category._id });
    await Shop.create({ owner: raceSeller._id, name: "سوق الأمل", phone: "94" });

    const productSearch = (q) => req("GET", `/api/products/search?q=${encodeURIComponent(q)}`);
    const foundOnly = (res, name) => res.body?.total === 1 && res.body.products?.[0]?.name === name;

    r = await productSearch("حقيبة أطفال");
    check("the exact spelling still works", foundOnly(r, "Variant Bag"));
    r = await productSearch("اطفال");
    check("no hamza (اطفال) finds أطفال", foundOnly(r, "Variant Bag"));
    r = await productSearch("حقيبه");
    check("ه for ة (حقيبه) finds حقيبة", foundOnly(r, "Variant Bag"));
    r = await productSearch("حَقِيبَة");
    check("vowel marks typed in the search are ignored", foundOnly(r, "Variant Bag"));
    r = await productSearch("حقيبة  أطفال");
    check("a double space still matches one space", foundOnly(r, "Variant Bag"));
    r = await productSearch("عسل جبلي");
    check("vowel marks stored in the name are skipped (عسلٌ جبليٌّ)", foundOnly(r, "Variant Honey"));
    r = await productSearch("أدوات");
    check("a hamza in the search finds a name stored without one", foundOnly(r, "Variant Tools"));
    r = await productSearch("حلوي");
    check("ي for ى (حلوي) finds حلوى", foundOnly(r, "Variant Sweets"));
    r = await productSearch("حقيبة اطفال مدرسية");
    check("...but it's still a 'contains' search: an extra word → nothing", r.body?.total === 0);

    r = await req("GET", `/api/search?q=${encodeURIComponent("الامل")}`);
    check("global search: الامل finds the shop سوق الأمل", r.body?.counts?.shops === 1 && r.body.shops?.[0]?.name === "سوق الأمل");
    r = await req("GET", `/api/search?q=${encodeURIComponent("اطفال")}`);
    check("global search: اطفال finds the product too", r.body?.counts?.products === 1);
    r = await req("GET", `/api/admin/products?q=${encodeURIComponent("اطفال")}`, { token: adminToken });
    check("admin search follows the same rule", r.body?.products?.length === 1 && r.body.products[0]?.name === "Variant Bag");

    // ===== Static product images (served by express.static, not a controller) =====
    // We call fetch directly instead of req(), because req() expects a JSON body
    // and an image is binary.
    console.log("\nGET /images/products/:file (static images)");

    let img = await fetch(base + "/images/products/headphones.webp");
    check("an existing image → 200", img.status === 200);
    check("...served as image/webp", img.headers.get("content-type") === "image/webp");
    check(
      "...with a 7-day browser cache header",
      (img.headers.get("cache-control") || "").includes("max-age=604800")
    );
    const bytes = (await img.arrayBuffer()).byteLength;
    check("...and actual file bytes in the body", bytes > 0);

    img = await fetch(base + "/images/products/does-not-exist.webp");
    check("a missing image → 404 (falls through to the JSON 404 handler)", img.status === 404);

    // %2e%2e is an encoded "..". A plain "../" would be tidied away by fetch
    // itself before it ever reached the server, so it wouldn't test anything.
    img = await fetch(base + "/images/%2e%2e/app.js");
    check("can't escape the images folder with ../ → not 200", img.status !== 200);

    // ============ Delivery areas when creating a shop (slice 20.1) ============
    // A new shop may come WITH its delivery areas, so a seller sets them up at
    // sign-up instead of forgetting them later. The rules are exactly those of
    // PATCH /api/shops/:shopId/delivery-zones (one shared check now). Leaving
    // them out is still fine: that shop is simply pickup-only.
    console.log("\nDelivery areas when creating a shop (slice 20.1)");

    const zonesSignup = (email, deliveryZones) =>
      req("POST", "/api/auth/seller/register", {
        body: {
          name: "Zones Seller",
          email,
          password: "secret123",
          phone: "0599111222",
          shop: { name: "Zones Market", category: category._id.toString(), deliveryZones },
        },
      });
    const zoneFee = (shop, areaName) => shop?.deliveryZones?.find((z) => z.area?.name === areaName)?.fee;

    r = await zonesSignup("zones.seller@test.com", [
      { area: rimal.id, fee: 5 },
      { area: nuseirat.id, fee: 0 },
    ]);
    const zonesShop = r.body?.shop;
    const zonesSellerToken = r.body?.token;
    check("seller sign-up with 2 delivery areas → 201", r.status === 201 && zonesShop?.deliveryZones?.length === 2);
    check("...the reply shows each area's name with its fee", zoneFee(zonesShop, "Rimal") === 5);
    check("...free delivery stays 0, not missing", zoneFee(zonesShop, "Nuseirat") === 0);
    check("...only the zones are filled in: category stays a plain id", zonesShop?.category === category._id.toString());
    let zonesStored = await Shop.findById(zonesShop?._id);
    check("...and the areas are saved", zonesStored?.deliveryZones?.length === 2);

    r = await req("GET", `/api/shops?deliversTo=${rimal.id}`);
    check("...so customers in Rimal see the new shop at once", r.body?.shops?.some((s) => s._id === zonesShop?._id));

    r = await zonesSignup("zones.none@test.com", undefined);
    check("no delivery areas → 201, a pickup-only shop", r.status === 201 && r.body?.shop?.deliveryZones?.length === 0);
    r = await zonesSignup("zones.empty@test.com", []);
    check("an empty list → 201, also pickup-only", r.status === 201 && r.body?.shop?.deliveryZones?.length === 0);

    // Every rule of the delivery-zones endpoint applies, and when one fails
    // NOTHING is saved: no account, so the same email can try again.
    const badZoneCases = [
      ["an invalid area id", [{ area: "abc", fee: 5 }], "Invalid area id"],
      ["an unknown area", [{ area: FAKE_ID, fee: 5 }], "Area not found"],
      ["the same area twice", [{ area: rimal.id, fee: 5 }, { area: rimal.id, fee: 9 }], "Duplicate delivery zone"],
      [
        "the same area twice, once in capital letters",
        [{ area: rimal.id, fee: 5 }, { area: rimal.id.toUpperCase(), fee: 9 }],
        "Duplicate delivery zone",
      ],
      ["an area an admin hid", [{ area: retiredArea.id, fee: 5 }], "Retired Area is no longer a delivery area"],
      ["a negative fee", [{ area: rimal.id, fee: -1 }], "Fee cannot be negative"],
      ["61 areas", Array.from({ length: 61 }, () => ({ area: rimal.id, fee: 1 })), "Too many delivery zones"],
    ];
    for (const [what, zones, message] of badZoneCases) {
      r = await zonesSignup("zones.bad@test.com", zones);
      check(`sign-up with ${what} → 400 "${message}"`, r.status === 400 && r.body?.error === message);
    }
    check("...and none of those created an account", !(await User.exists({ email: "zones.bad@test.com" })));

    // A seller adding another shop from the dashboard.
    r = await req("POST", "/api/shops", {
      token: zonesSellerToken,
      body: { name: "Zones Second", phone: "12", deliveryZones: [{ area: khanYounis.id, fee: 7 }] },
    });
    check("POST /api/shops with a delivery area → 201, with its name", r.status === 201 && zoneFee(r.body?.shop, "Khan Younis") === 7);
    r = await req("POST", "/api/shops", {
      token: zonesSellerToken,
      body: { name: "Zones Bad", phone: "12", deliveryZones: [{ area: retiredArea.id, fee: 1 }] },
    });
    check(
      "...an area an admin hid → 400, and no shop is made",
      r.status === 400 && r.body?.error === "Retired Area is no longer a delivery area" && !(await Shop.exists({ name: "Zones Bad" }))
    );

    // An admin adding a shop for a seller.
    const zonesSellerId = zonesShop?.owner;
    r = await req("POST", `/api/admin/users/${zonesSellerId}/shops`, {
      token: adminToken,
      body: { name: "Zones Admin Made", phone: "13", deliveryZones: [{ area: nuseirat.id, fee: 4 }] },
    });
    check("an admin adds a shop for a seller with a delivery area → 201", r.status === 201 && zoneFee(r.body?.shop, "Nuseirat") === 4);
    r = await req("POST", `/api/admin/users/${zonesSellerId}/shops`, {
      token: adminToken,
      body: { name: "Zones Admin Bad", phone: "13", deliveryZones: [{ area: FAKE_ID, fee: 4 }] },
    });
    check("...an unknown area → 400, no shop", r.status === 400 && r.body?.error === "Area not found" && !(await Shop.exists({ name: "Zones Admin Bad" })));

    // An admin creating a seller account (which always comes with a shop).
    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: {
        name: "Zones By Admin",
        email: "zones.byadmin@test.com",
        password: "secret123",
        phone: "0599111333",
        role: "seller",
        shop: { name: "Zones Admin Shop", deliveryZones: [{ area: rimal.id, fee: 2 }] },
      },
    });
    check("an admin creates a seller + shop with a delivery area → 201", r.status === 201 && zoneFee(r.body?.shop, "Rimal") === 2);
    r = await req("POST", "/api/admin/users", {
      token: adminToken,
      body: {
        name: "Zones By Admin",
        email: "zones.byadmin2@test.com",
        password: "secret123",
        phone: "0599111444",
        role: "seller",
        shop: { name: "Zones Admin Shop 2", deliveryZones: [{ area: "abc", fee: 2 }] },
      },
    });
    check(
      "...a bad area → 400, and no account is made",
      r.status === 400 && r.body?.error === "Invalid area id" && !(await User.exists({ email: "zones.byadmin2@test.com" }))
    );

    // Editing a shop's details must NOT be a back door around the checks above:
    // delivery areas change only through their own endpoint.
    r = await req("PATCH", `/api/shops/${zonesShop?._id}`, {
      token: zonesSellerToken,
      body: { description: "Still delivering", deliveryZones: [{ area: retiredArea.id, fee: 1 }] },
    });
    zonesStored = await Shop.findById(zonesShop?._id);
    check(
      "PATCH /api/shops/:id ignores deliveryZones (the other changes still save)",
      r.status === 200 && zonesStored?.deliveryZones?.length === 2 && zonesStored.description === "Still delivering"
    );

    // ...and the seller can change their mind later, in shop settings.
    r = await req("PATCH", `/api/shops/${zonesShop?._id}/delivery-zones`, {
      token: zonesSellerToken,
      body: { zones: [{ area: khanYounis.id, fee: 3 }] },
    });
    check("later, in shop settings: switch to another area → 200", r.status === 200 && zoneFee(r.body?.shop, "Khan Younis") === 3 && r.body.shop.deliveryZones.length === 1);
    r = await req("PATCH", `/api/shops/${zonesShop?._id}/delivery-zones`, {
      token: zonesSellerToken,
      body: { zones: [] },
    });
    check("...or stop delivering (pickup only) → 200", r.status === 200 && r.body?.shop?.deliveryZones?.length === 0);

    // ============ Add an existing product (slice 20.2) ============
    // The seller's "add item" page searches the catalog FIRST, so they add the
    // product that's already there instead of creating a second "Zaatar Mix".
    // Each result says whether THIS shop already sells it, and how many open
    // shops do.
    console.log("\nGET /api/seller/products/search (add an existing product, slice 20.2)");

    const addSeller = await User.create({ name: "Add Seller", email: "add.seller@test.com", passwordHash: "x", role: "seller" });
    const addToken = tokenFor(addSeller);
    const addShopX = await Shop.create({ owner: addSeller._id, name: "Add Shop X", phone: "60" });
    const addShopY = await Shop.create({ owner: addSeller._id, name: "Add Shop Y", phone: "61" });
    const rivalSeller = await User.create({ name: "Rival", email: "rival@test.com", passwordHash: "x", role: "seller" });
    const rivalOpen = await Shop.create({ owner: rivalSeller._id, name: "Rival Open", phone: "62" });
    const rivalClosed = await Shop.create({ owner: rivalSeller._id, name: "Rival Closed", phone: "63", isActive: false });

    const zaatarMix = await Product.create({ name: "Zaatar Mix 250g", nameAr: "زعتر مخلوط", category: category._id });
    const zaatarBread = await Product.create({ name: "Zaatar Bread", nameAr: "خبز بالزعتر", category: category._id });
    await Product.create({ name: "Zaatar Secret", nameAr: "زعتر سري", category: category._id, isActive: false });
    const zaatarOil = await Product.create({ name: "Zaatar Oil", nameAr: "زيت زعتر", category: category._id });

    const mixInX = await Listing.create({ shop: addShopX._id, product: zaatarMix._id, price: 5 });
    await Listing.create({ shop: rivalOpen._id, product: zaatarMix._id, price: 6 });
    await Listing.create({ shop: rivalOpen._id, product: zaatarBread._id, price: 3 });
    await Listing.create({ shop: rivalClosed._id, product: zaatarBread._id, price: 4 });

    const catalogUrl = (params) => `/api/seller/products/search?${new URLSearchParams(params)}`;
    const inResults = (res, name) => res.body?.products?.find((p) => p.name === name);

    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar" }));
    check("no token → 401", r.status === 401);
    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar" }), { token: customerToken });
    check("a customer → 403", r.status === 403);
    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar" }), { token: adminToken });
    check("an admin → 403 (the seller dashboard is for sellers)", r.status === 403);

    r = await req("GET", catalogUrl({ q: "zaatar" }), { token: addToken });
    check("no shop chosen → 400", r.status === 400 && r.body?.error === "A shop is required");
    r = await req("GET", catalogUrl({ shop: "abc", q: "zaatar" }), { token: addToken });
    check("an invalid shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("GET", catalogUrl({ shop: rivalOpen.id, q: "zaatar" }), { token: addToken });
    check("someone else's shop → 403", r.status === 403);
    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar", category: "abc" }), { token: addToken });
    check("an invalid category → 400", r.status === 400 && r.body?.error === "Invalid category id");

    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar" }), { token: addToken });
    check("search → 200, the usual paged shape", r.status === 200 && r.body?.page === 1 && typeof r.body?.limit === "number");
    check("finds the 3 visible zaatar products", r.body?.total === 3 && r.body?.products?.length === 3);
    check("...never the one an admin hid", !inResults(r, "Zaatar Secret"));
    let mixHit = inResults(r, "Zaatar Mix 250g");
    let breadHit = inResults(r, "Zaatar Bread");
    const oilHit = inResults(r, "Zaatar Oil");
    check("a product this shop sells: alreadyListed + its listing id", mixHit?.alreadyListed === true && mixHit?.listing === mixInX.id);
    check("...sold in 2 open shops (mine + the rival's)", mixHit?.shopCount === 2);
    check("a product only others sell: not listed, listing null", breadHit?.alreadyListed === false && breadHit?.listing === null);
    check("...a CLOSED shop doesn't count in shopCount", breadHit?.shopCount === 1);
    check("a product nobody sells yet: shopCount 0", oilHit?.shopCount === 0 && oilHit?.alreadyListed === false);
    check("results still carry the category name, like every product read", mixHit?.category?.name === "Grocery");

    r = await req("GET", catalogUrl({ shop: addShopY.id, q: "zaatar" }), { token: addToken });
    check("for my OTHER shop, the same product is not listed yet", inResults(r, "Zaatar Mix 250g")?.alreadyListed === false);

    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "زعتر" }), { token: addToken });
    check("searching in Arabic finds them too", r.body?.total === 3);

    r = await req("GET", catalogUrl({ shop: addShopX.id }), { token: addToken });
    check(
      "no search words → the whole visible catalog, newest first",
      r.status === 200 &&
        r.body?.total === (await Product.countDocuments({ isActive: { $ne: false } })) &&
        r.body.products?.[0]?.name === "Zaatar Oil"
    );

    // Picking a result adds it with the endpoint that already exists.
    r = await req("POST", `/api/shops/${addShopX.id}/listings`, {
      token: addToken,
      body: { product: zaatarBread.id, price: 3.5 },
    });
    check("adding a found product to my shop → 201", r.status === 201);
    r = await req("GET", catalogUrl({ shop: addShopX.id, q: "zaatar bread" }), { token: addToken });
    breadHit = inResults(r, "Zaatar Bread");
    check("...now it shows as already listed, sold in 2 open shops", breadHit?.alreadyListed === true && breadHit?.shopCount === 2);

    // Adding a product the shop already sells: the 409 now says so with a
    // code, and carries the existing listing's id so the app can open
    // "edit price" instead.
    r = await req("POST", `/api/shops/${addShopX.id}/listings`, {
      token: addToken,
      body: { product: zaatarMix.id, price: 9 },
    });
    check("adding it twice → 409 already_listed", r.status === 409 && r.body?.code === "already_listed");
    check("...with the existing listing's id in details", r.body?.details?.listing === mixInX.id);

    // The error handler passes `details` on only for errors WE created.
    console.log("\nError handler: the optional `details`");
    fr = fakeRes();
    errorHandler({ status: 409, message: "Taken", code: "already_listed", details: { listing: "x1" } }, {}, fr, () => {});
    check("our own error with details → sent next to error and code", fr.statusCode === 409 && fr.body.details?.listing === "x1");
    fr = fakeRes();
    errorHandler({ status: 500, message: "boom", details: { secret: "x" } }, {}, fr, () => {});
    check("a 5xx never sends its details", fr.statusCode === 500 && !("details" in fr.body));

    // ============ Duplicate product names are refused (slice 20.3) ============
    // Two products with the same name split the price comparison in two, and a
    // customer can't tell them apart anyway. So a product whose English OR
    // Arabic name EXACTLY equals a visible product's name is refused, and the
    // reply shows the existing product so the app can offer "add this one
    // instead". "Exactly" ignores capitals, extra spaces and Arabic spelling
    // variants, like the search. There is no override.
    console.log("\nDuplicate product names (slice 20.3)");

    const newProduct = (body, token = addToken) =>
      req("POST", "/api/products", {
        token,
        body: { category: category._id.toString(), ...body },
      });
    const sameCount = async (name) => Product.countDocuments({ name });

    r = await newProduct({ name: "Zaatar Mix 250g", nameAr: "زعتر جديد" });
    check("the same English name → 409 product_exists", r.status === 409 && r.body?.code === "product_exists");
    check("...details name the field and the existing product", r.body?.details?.field === "name" && r.body.details.product?._id === zaatarMix.id);
    check(
      "...with what a result card needs (names, photo, category name)",
      r.body?.details?.product?.nameAr === "زعتر مخلوط" &&
        typeof r.body.details.product.imageUrl === "string" &&
        r.body.details.product.category?.name === "Grocery"
    );
    check("...and nothing is saved", (await sameCount("Zaatar Mix 250g")) === 1);

    r = await newProduct({ name: "  zaatar   MIX 250G ", nameAr: "زعتر جديد" });
    check("capitals and extra spaces don't make it different → 409", r.status === 409 && r.body?.details?.field === "name");

    r = await newProduct({ name: "Mixed Thyme", nameAr: "زَعتر مخلوط" });
    check("the same Arabic name (vowel marks typed) → 409 on nameAr", r.status === 409 && r.body?.details?.field === "nameAr" && r.body.details.product?._id === zaatarMix.id);

    await Product.create({ name: "Green Oil Jar", nameAr: "زيت أخضر", category: category._id });
    r = await newProduct({ name: "Another Green Oil", nameAr: "زيت اخضر" });
    check("اخضر without the hamza equals أخضر → 409", r.status === 409 && r.body?.details?.field === "nameAr");

    // "Variant Honey" was stored WITH vowel marks, the last one after the
    // final letter: عسلٌ جبليٌّ
    r = await newProduct({ name: "Mountain Honey", nameAr: "عسل جبلي" });
    check("marks stored after the last letter still count as the same name → 409", r.status === 409 && r.body?.details?.field === "nameAr");

    r = await newProduct({ name: "Zaatar Mix 250g", nameAr: "زعتر جديد" }, adminToken);
    check("the rule is the same for an admin → 409", r.status === 409);

    r = await newProduct({ name: "Brown Zaatar Mix 250g", nameAr: "زعتر بني" });
    check("a LONGER name that contains an existing one is fine → 201", r.status === 201);
    r = await newProduct({ name: "Zaatar Secret", nameAr: "زعتر سري" });
    check("the name of a product an admin HID is free again → 201", r.status === 201);

    // Renaming follows the same rule, for the names that actually change.
    r = await newProduct({ name: "Fresh Thyme Bunch", nameAr: "زعتر أخضر طازج", description: "A bunch" });
    const thymeId = r.body?.product?._id;
    check("(setup) a product the seller created → 201", r.status === 201);
    r = await req("PATCH", `/api/products/${thymeId}`, { token: addToken, body: { name: "Zaatar Bread" } });
    check("renaming it to an existing name → 409 product_exists", r.status === 409 && r.body?.code === "product_exists" && r.body.details?.product?._id === zaatarBread.id);
    r = await req("PATCH", `/api/products/${thymeId}`, { token: addToken, body: { nameAr: "خبز بالزعتر" } });
    check("...the same for the Arabic name", r.status === 409 && r.body?.details?.field === "nameAr");
    r = await req("PATCH", `/api/products/${thymeId}`, {
      token: addToken,
      body: { name: "Fresh Thyme Bunch", nameAr: "زعتر أخضر طازج", description: "A big bunch" },
    });
    check("the whole form sent back with its OWN names unchanged → 200", r.status === 200 && r.body?.product?.description === "A big bunch");
    r = await req("PATCH", `/api/products/${thymeId}`, { token: addToken, body: { name: "Fresh thyme bunch" } });
    check("changing only the capitals of its own name → 200 (it doesn't clash with itself)", r.status === 200 && r.body?.product?.name === "Fresh thyme bunch");

    // Duplicates that already exist (live data has some) must not freeze
    // their products: an unchanged name isn't checked.
    await Product.create({ name: "Legacy Twin", nameAr: "توأم قديم", category: category._id });
    const legacyTwin = await Product.create({ name: "Legacy Twin", nameAr: "توأم قديم", category: category._id, createdBy: addSeller._id });
    r = await req("PATCH", `/api/products/${legacyTwin.id}`, {
      token: addToken,
      body: { name: "Legacy Twin", nameAr: "توأم قديم", description: "Still editable" },
    });
    check("an OLD duplicate can still be edited when its names don't change → 200", r.status === 200 && r.body?.product?.description === "Still editable");

    // ============ Product photos: upload and remove (slice 20.4) ============
    // A seller (or admin) uploads a photo; the server checks it really is a
    // JPEG/PNG/WebP, turns it upright, shrinks it to 800×800 on white, converts
    // it to WebP, removes every bit of hidden data (like the phone's GPS
    // position) and stores it in MongoDB. Render deletes files written while
    // the server runs, so the database is the only safe place.
    console.log("\nPOST/DELETE /api/products/:id/image (photo uploads, slice 20.4)");

    // An upload is sent as multipart/form-data (a "form with a file"), not
    // JSON, so req() can't send it. FormData and Blob are built into Node.
    async function sendPhoto(method, path, { token, file, filename = "photo.jpg", type = "image/jpeg", field = "image" } = {}) {
      const headers = { "X-Forwarded-For": nextFakeIp() };
      if (token) headers.Authorization = "Bearer " + token;
      const form = new FormData();
      if (file) form.append(field, new Blob([file], { type }), filename);
      const res = await fetch(base + path, { method, headers, body: form });
      let json = null;
      try {
        json = await res.json();
      } catch {
        /* no JSON body */
      }
      return { status: res.status, body: json };
    }
    // (A missing url or unreadable bytes give a harmless answer, so a broken
    // upload shows up as a failed check instead of stopping the whole run.)
    const fetchImage = async (url) => {
      const res = await fetch(base + (url || "/images/uploads/missing"));
      return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    };
    const imageMeta = (bytes) => sharp(bytes).metadata().catch(() => ({}));
    // The colour of one pixel, as [red, green, blue].
    const pixelAt = async (bytes, x, y) => {
      try {
        const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
        const i = (y * info.width + x) * info.channels;
        return [data[i], data[i + 1], data[i + 2]];
      } catch {
        return [0, 0, 0];
      }
    };
    const isWhite = (rgb) => rgb.every((v) => v > 245);
    const isRed = (rgb) => rgb[0] > 180 && rgb[1] < 40 && rgb[2] < 40;
    // EXIF keeps GPS data behind the tag number 0x8825 ("GPSInfo").
    const hasGpsTag = (exif) => !!exif && (exif.includes(Buffer.from([0x88, 0x25])) || exif.includes(Buffer.from([0x25, 0x88])));
    const UPLOAD_URL = /^\/images\/uploads\/[0-9a-f]{24}\.webp$/;

    // A WIDE red photo that the phone flagged "turn 90° to view" (orientation
    // 6, the usual portrait photo), with a GPS position in it.
    const phonePhoto = await sharp({ create: { width: 1200, height: 600, channels: 3, background: { r: 220, g: 0, b: 0 } } })
      .jpeg()
      .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "31/1 30/1 0/1" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const phoneMeta = await sharp(phonePhoto).metadata();
    check("(setup) the test photo is flagged 'turn 90°' and carries GPS data", phoneMeta.orientation === 6 && hasGpsTag(phoneMeta.exif));
    const seeThroughPng = await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const tinyGif = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#00ff00" } }).gif().toBuffer();
    const hugePhoto = await sharp({ create: { width: 9000, height: 9000, channels: 3, background: "#000000" } }).jpeg({ quality: 10 }).toBuffer();

    const photoJar = await Product.create({ name: "Photo Test Jar", nameAr: "مرطبان تجربة", category: category._id, createdBy: addSeller._id });
    const jarImageUrl = (id = photoJar.id) => `/api/products/${id}/image`;
    const imagesBefore = await Image.countDocuments();

    r = await sendPhoto("POST", jarImageUrl(), { file: phonePhoto });
    check("no token → 401", r.status === 401);
    r = await sendPhoto("POST", jarImageUrl(), { token: customerToken, file: phonePhoto });
    check("a customer → 403", r.status === 403);
    r = await sendPhoto("POST", jarImageUrl("abc"), { token: addToken, file: phonePhoto });
    check("an invalid product id → 400", r.status === 400 && r.body?.error === "Invalid product id");
    r = await sendPhoto("POST", jarImageUrl(FAKE_ID), { token: addToken, file: phonePhoto });
    check("an unknown product → 404", r.status === 404);
    // (Zaatar Oil: nobody created it on record and nobody sells it, so this
    // seller may not edit it, and the "first photo" rule of 20.5 doesn't apply.)
    r = await sendPhoto("POST", jarImageUrl(zaatarOil.id), { token: addToken, file: phonePhoto });
    check("a product the seller may not edit → 403 (the same rule as renaming it)", r.status === 403 && r.body?.error === "You can only edit products you added");

    r = await req("POST", jarImageUrl(), { token: addToken, body: {} });
    check("no photo at all (a JSON body) → 400 image_required", r.status === 400 && r.body?.code === "image_required");
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: phonePhoto, field: "photo" });
    check("the photo in a field not named `image` → 400 image_required", r.status === 400 && r.body?.code === "image_required");
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: Buffer.from("this is not a photo"), filename: "cat.jpg" });
    check("a text file named .jpg → 400 invalid_image (the content counts, not the name)", r.status === 400 && r.body?.code === "invalid_image");
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: tinyGif, filename: "x.gif", type: "image/gif" });
    check("a GIF → 400 invalid_image (JPEG, PNG or WebP only)", r.status === 400 && r.body?.code === "invalid_image");
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: Buffer.alloc(6 * 1024 * 1024, 1) });
    check("over 5 MB → 413 image_too_large", r.status === 413 && r.body?.code === "image_too_large");
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: hugePhoto });
    check(
      "a small file that unpacks into 81 megapixels → 413 image_too_large",
      hugePhoto.length < 1024 * 1024 && r.status === 413 && r.body?.code === "image_too_large"
    );
    check("...none of the refused uploads stored anything", (await Image.countDocuments()) === imagesBefore);

    // --- the real upload ---
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: phonePhoto });
    const firstPhotoUrl = r.body?.product?.imageUrl;
    check("the creator uploads a photo → 200, imageUrl is an /images/uploads/ path", r.status === 200 && UPLOAD_URL.test(firstPhotoUrl || ""));
    check("...the reply is the updated product (category name filled in, creator not shown)", r.body?.product?.category?.name === "Grocery" && r.body.product.createdBy === undefined);
    r = await req("GET", `/api/products/${photoJar.id}`);
    check("...the public product page shows the new photo", r.body?.product?.imageUrl === firstPhotoUrl);

    let served = await fetchImage(firstPhotoUrl);
    check("the photo is served → 200 image/webp", served.status === 200 && served.headers.get("content-type") === "image/webp");
    check(
      "...cached by browsers for a year (a replaced photo gets a NEW address)",
      /max-age=31536000/.test(served.headers.get("cache-control") || "") && /immutable/.test(served.headers.get("cache-control") || "")
    );
    check("...and the browser is told not to guess another file type", served.headers.get("x-content-type-options") === "nosniff");
    let servedMeta = await imageMeta(served.bytes);
    check("...it's a real WebP, 800×800", servedMeta.format === "webp" && servedMeta.width === 800 && servedMeta.height === 800);
    check("...with NO hidden data left (no EXIF, so no GPS position)", servedMeta.exif === undefined && !hasGpsTag(served.bytes));
    check(
      "...turned upright: the wide photo now stands tall, white on the sides",
      isWhite(await pixelAt(served.bytes, 50, 400)) && isRed(await pixelAt(served.bytes, 400, 50))
    );
    check("...and small (under 100 KB)", served.bytes.length < 100 * 1024);

    // --- replacing it ---
    r = await sendPhoto("POST", jarImageUrl(), { token: addToken, file: seeThroughPng, filename: "clear.png", type: "image/png" });
    const secondPhotoUrl = r.body?.product?.imageUrl;
    check("uploading again → 200, a NEW address", r.status === 200 && UPLOAD_URL.test(secondPhotoUrl || "") && secondPhotoUrl !== firstPhotoUrl);
    served = await fetchImage(firstPhotoUrl);
    check("...the old photo is deleted (its address → 404)", served.status === 404);
    check("...so the product still holds just one stored photo", (await Image.countDocuments()) === imagesBefore + 1);
    served = await fetchImage(secondPhotoUrl);
    servedMeta = await imageMeta(served.bytes);
    check(
      "a see-through PNG becomes a product photo on white (nothing see-through)",
      servedMeta.hasAlpha === false && isWhite(await pixelAt(served.bytes, 400, 400))
    );

    // `npm run seed:product-images` used to put every product without a
    // committed photo file back on the placeholder. It must never wipe uploads.
    const photoSeedRun = await runImageSeed();
    check(
      "the image seed leaves an uploaded photo alone",
      photoSeedRun.code === 0 && (await Product.findById(photoJar._id))?.imageUrl === secondPhotoUrl
    );

    // --- removing it ---
    r = await sendPhoto("DELETE", jarImageUrl());
    check("remove: no token → 401", r.status === 401);
    r = await req("DELETE", jarImageUrl(), { token: tokenFor(rivalSeller) });
    check("remove: a seller who may not edit it → 403", r.status === 403);
    r = await req("DELETE", jarImageUrl(), { token: addToken });
    check("remove → 200, back on the placeholder", r.status === 200 && r.body?.product?.imageUrl === "/images/products/default.jpg");
    served = await fetchImage(secondPhotoUrl);
    check("...and the stored photo is deleted", served.status === 404 && (await Image.countDocuments()) === imagesBefore);
    r = await req("DELETE", jarImageUrl(), { token: addToken });
    check("remove again → 200, nothing to do", r.status === 200 && r.body?.product?.imageUrl === "/images/products/default.jpg");

    // An admin may set the photo of any product (here, one with no creator).
    r = await sendPhoto("POST", jarImageUrl(zaatarMix.id), { token: adminToken, file: phonePhoto });
    check("an admin uploads a photo for any product → 200", r.status === 200 && UPLOAD_URL.test(r.body?.product?.imageUrl || ""));

    served = await fetchImage("/images/uploads/not-an-image.webp");
    check("a made-up photo address → 404", served.status === 404);
    served = await fetchImage(`/images/uploads/${FAKE_ID}.webp`);
    check("a well-formed address that matches no photo → 404", served.status === 404);

    // Three uploads for the same product at the same moment. Each one replaces
    // whatever photo it SAW; one that loses the race gets 409 image_changed
    // and its own photo is deleted. Either way, exactly one photo is left.
    const imagesBeforeRace = await Image.countDocuments();
    const photoRace = await Promise.all([1, 2, 3].map(() => sendPhoto("POST", jarImageUrl(), { token: addToken, file: phonePhoto })));
    const photoRaceStatuses = photoRace.map((x) => x.status);
    check(
      "3 uploads at once → each one 200 or 409 image_changed",
      photoRaceStatuses.includes(200) && photoRace.every((x) => x.status === 200 || (x.status === 409 && x.body?.code === "image_changed"))
    );
    const jarAfterRace = await Product.findById(photoJar._id);
    served = await fetchImage(jarAfterRace.imageUrl);
    check(
      "...and exactly ONE stored photo is left, the one the product shows",
      (await Image.countDocuments()) === imagesBeforeRace + 1 && served.status === 200
    );

    // ============ The "first photo" rule (slice 20.5) ============
    // Most products have no creator on record, so only an admin could give
    // them a photo. To fill the catalog faster: while a product still shows
    // the placeholder, ANY seller who sells it may add its FIRST photo.
    // Replacing or removing a real photo still follows the edit rule.
    console.log("\nThe first photo of a product (slice 20.5)");

    const makeSeller = async (tag) => {
      const user = await User.create({ name: `Photo ${tag}`, email: `photo.${tag}@test.com`, passwordHash: "x", role: "seller" });
      const shop = await Shop.create({ owner: user._id, name: `Photo Shop ${tag}`, phone: "70" });
      return { user, shop, token: tokenFor(user) };
    };
    const lampSeller = await makeSeller("lamp");
    const lampRival = await makeSeller("rival");
    const bystander = await makeSeller("bystander");
    // No creator on record, still on the placeholder, sold by two sellers.
    const lamp = await Product.create({ name: "First Photo Lamp", nameAr: "مصباح الصورة الأولى", category: category._id });
    await Listing.create({ shop: lampSeller.shop._id, product: lamp._id, price: 20 });
    await Listing.create({ shop: lampRival.shop._id, product: lamp._id, price: 21 });
    const lampImageUrl = `/api/products/${lamp.id}/image`;

    r = await sendPhoto("POST", lampImageUrl, { token: bystander.token, file: phonePhoto });
    check("a seller who doesn't sell it → 403", r.status === 403);
    r = await sendPhoto("POST", lampImageUrl, { token: lampSeller.token, file: phonePhoto });
    const lampPhotoUrl = r.body?.product?.imageUrl;
    check("a seller who sells it adds the FIRST photo → 200", r.status === 200 && UPLOAD_URL.test(lampPhotoUrl || ""));
    r = await sendPhoto("POST", lampImageUrl, { token: lampSeller.token, file: seeThroughPng, filename: "x.png", type: "image/png" });
    check("...but can't REPLACE it (that's the edit rule) → 403", r.status === 403);
    r = await req("DELETE", lampImageUrl, { token: lampSeller.token });
    check("...nor remove it → 403", r.status === 403);
    r = await sendPhoto("POST", lampImageUrl, { token: lampRival.token, file: phonePhoto });
    check("another seller who sells it: too late, it has a photo → 403", r.status === 403);
    check("...the first photo is still the one shown", (await Product.findById(lamp._id))?.imageUrl === lampPhotoUrl);
    r = await sendPhoto("POST", lampImageUrl, { token: adminToken, file: seeThroughPng, filename: "x.png", type: "image/png" });
    check("an admin can still replace it → 200", r.status === 200 && r.body?.product?.imageUrl !== lampPhotoUrl);

    // Two sellers adding the first photo at the same moment: one wins. The
    // other gets 409 image_changed (it saw the placeholder, but lost the race)
    // or 403 (it arrived after the photo was set). Either way: one photo.
    const kettle = await Product.create({ name: "First Photo Kettle", nameAr: "غلاية الصورة الأولى", category: category._id });
    await Listing.create({ shop: lampSeller.shop._id, product: kettle._id, price: 30 });
    await Listing.create({ shop: lampRival.shop._id, product: kettle._id, price: 31 });
    const imagesBeforeFirstRace = await Image.countDocuments();
    const firstRace = await Promise.all(
      [lampSeller, lampRival].map((s) => sendPhoto("POST", `/api/products/${kettle.id}/image`, { token: s.token, file: phonePhoto }))
    );
    const firstRaceWins = firstRace.filter((x) => x.status === 200).length;
    check(
      "2 sellers at once → exactly one 200, the other 409 image_changed or 403",
      firstRaceWins === 1 && firstRace.every((x) => x.status === 200 || x.status === 403 || (x.status === 409 && x.body?.code === "image_changed"))
    );
    check("...and exactly one photo is stored", (await Image.countDocuments()) === imagesBeforeFirstRace + 1);

    // ============ Upload limit (slice 20.5) ============
    // Shrinking photos costs the server work, so one account may start at most
    // UPLOAD_MAX_PER_HOUR uploads an hour (30 by default, 20 in these tests).
    // Every attempt counts, even a refused one.
    console.log("\nUpload limit per account (slice 20.5)");

    const busy = await makeSeller("busy");
    const busyProduct = await Product.create({ name: "Busy Uploads Box", nameAr: "صندوق كثير الصور", category: category._id, createdBy: busy.user._id });
    const busyImageUrl = `/api/products/${busyProduct.id}/image`;
    const busyCodes = [];
    for (let i = 0; i < 20; i++) {
      // A JSON body: no photo, so each one is a quick 400 image_required. It
      // still counts as an upload attempt.
      busyCodes.push((await req("POST", busyImageUrl, { token: busy.token, body: {} })).status);
    }
    check("(setup) 20 attempts in a row → none refused by the limit", busyCodes.every((c) => c === 400));
    r = await req("POST", busyImageUrl, { token: busy.token, body: {} });
    check("the 21st within the hour → 429 too_many_uploads", r.status === 429 && r.body?.code === "too_many_uploads");
    check("...with a Retry-After header saying how long to wait", Number(r.headers.get("retry-after")) > 0);
    r = await sendPhoto("POST", busyImageUrl, { token: busy.token, file: phonePhoto });
    check("...a real photo is refused too while over the limit", r.status === 429);
    r = await req("DELETE", busyImageUrl, { token: busy.token });
    check("removing a photo isn't limited → 200", r.status === 200);
    r = await sendPhoto("POST", `/api/products/${kettle.id}/image`, { token: adminToken, file: phonePhoto });
    check("the limit is per account: someone else can still upload → 200", r.status === 200);

    // ============ Shop logos (slice 20.6) ============
    // The same upload pipeline as product photos, but 400×400 with
    // see-through parts KEPT (logos are often cut-out shapes). Only the shop's
    // owner or an admin may set it, and a logo is now set ONLY by uploading:
    // a logoUrl sent in a shop's details is ignored.
    console.log("\nPOST/DELETE /api/shops/:id/logo (shop logos, slice 20.6)");

    const logoOwner = await makeSeller("logo");
    const logoOther = await makeSeller("logo-other");
    const logoUrlFor = (id = logoOwner.shop.id) => `/api/shops/${id}/logo`;
    // A see-through square with a solid blue box in the middle.
    const cutOutLogo = await sharp({ create: { width: 300, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: { create: { width: 100, height: 100, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } }, left: 100, top: 100 }])
      .png()
      .toBuffer();
    // How see-through one pixel is: 0 = fully see-through, 255 = solid.
    const alphaAt = async (bytes, x, y) => {
      try {
        const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        return data[(y * info.width + x) * info.channels + 3];
      } catch {
        return -1;
      }
    };
    const imagesBeforeLogos = await Image.countDocuments();

    r = await sendPhoto("POST", logoUrlFor(), { file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("no token → 401", r.status === 401);
    r = await sendPhoto("POST", logoUrlFor(), { token: customerToken, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("a customer → 403", r.status === 403);
    r = await sendPhoto("POST", logoUrlFor("abc"), { token: logoOwner.token, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("an invalid shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await sendPhoto("POST", logoUrlFor(FAKE_ID), { token: logoOwner.token, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("an unknown shop → 404", r.status === 404 && r.body?.error === "Shop not found");
    r = await sendPhoto("POST", logoUrlFor(), { token: logoOther.token, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("another seller's shop → 403", r.status === 403);
    r = await req("POST", logoUrlFor(), { token: logoOwner.token, body: {} });
    check("no logo sent → 400 image_required", r.status === 400 && r.body?.code === "image_required");
    r = await sendPhoto("POST", logoUrlFor(), { token: logoOwner.token, file: Buffer.from("not a logo"), filename: "logo.png", type: "image/png" });
    check("not an image → 400 invalid_image", r.status === 400 && r.body?.code === "invalid_image");
    check("...nothing stored by any of those", (await Image.countDocuments()) === imagesBeforeLogos);

    r = await sendPhoto("POST", logoUrlFor(), { token: logoOwner.token, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    const firstLogoUrl = r.body?.shop?.logoUrl;
    check("the owner uploads a logo → 200, logoUrl is an /images/uploads/ path", r.status === 200 && UPLOAD_URL.test(firstLogoUrl || ""));
    served = await fetchImage(firstLogoUrl);
    servedMeta = await imageMeta(served.bytes);
    check("...served as a 400×400 WebP", served.status === 200 && servedMeta.format === "webp" && servedMeta.width === 400 && servedMeta.height === 400);
    check(
      "...that stays see-through around the shape (unlike a product photo)",
      servedMeta.hasAlpha === true && (await alphaAt(served.bytes, 5, 5)) === 0 && (await alphaAt(served.bytes, 200, 200)) === 255
    );

    r = await req("GET", `/api/shops/${logoOwner.shop.id}`);
    check("the public shop page shows the logo", r.body?.shop?.logoUrl === firstLogoUrl);
    r = await req("GET", `/api/search?type=shops&q=${encodeURIComponent("Photo Shop logo")}`);
    check("...so do search results", r.body?.results?.find((s) => s._id === logoOwner.shop.id)?.logoUrl === firstLogoUrl);

    r = await sendPhoto("POST", logoUrlFor(), { token: logoOwner.token, file: phonePhoto });
    const secondLogoUrl = r.body?.shop?.logoUrl;
    check("uploading again → 200, a NEW address", r.status === 200 && UPLOAD_URL.test(secondLogoUrl || "") && secondLogoUrl !== firstLogoUrl);
    served = await fetchImage(firstLogoUrl);
    check("...the old logo is deleted", served.status === 404 && (await Image.countDocuments()) === imagesBeforeLogos + 1);

    // A logo is set ONLY by uploading. A logoUrl in a shop's details used to be
    // stored as typed (any outside address); now it's silently dropped.
    r = await req("PATCH", `/api/shops/${logoOwner.shop.id}`, {
      token: logoOwner.token,
      body: { description: "Logo test", logoUrl: "https://evil.example/logo.png" },
    });
    check("PATCH /api/shops/:id ignores logoUrl (other changes still save)", r.status === 200 && r.body?.shop?.logoUrl === secondLogoUrl && r.body.shop.description === "Logo test");
    r = await req("POST", "/api/shops", { token: logoOwner.token, body: { name: "Logo Second", phone: "71", logoUrl: "https://evil.example/logo.png" } });
    check("POST /api/shops ignores logoUrl → no logo", r.status === 201 && r.body?.shop?.logoUrl === null);
    r = await req("POST", "/api/auth/seller/register", {
      body: { name: "Logo Signup", email: "logo.signup@test.com", password: "secret123", phone: "0599111555", shop: { name: "Logo Signup Shop", logoUrl: "https://evil.example/logo.png" } },
    });
    check("seller sign-up ignores logoUrl too → no logo", r.status === 201 && r.body?.shop?.logoUrl === null);

    // A shop an admin LOCKED: the seller can't put up a new logo (it may be the
    // very reason for the lock), but may take theirs down. An admin can do both.
    r = await req("PATCH", `/api/admin/shops/${logoOwner.shop.id}/lock`, { token: adminToken, body: { locked: true, reason: "Logo check" } });
    check("(setup) an admin locks the shop", r.status === 200);
    r = await sendPhoto("POST", logoUrlFor(), { token: logoOwner.token, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("locked: the seller can't upload a logo → 403 shop_locked", r.status === 403 && r.body?.code === "shop_locked");
    check("...the reply doesn't name the admin who locked it", r.status === 403 && !JSON.stringify(r.body).includes(admin._id.toString()));
    r = await req("DELETE", logoUrlFor(), { token: logoOwner.token });
    check("locked: the seller can still remove the logo → 200, logoUrl null", r.status === 200 && r.body?.shop?.logoUrl === null);
    check("...the reply doesn't show which admin locked it", r.status === 200 && r.body?.shop?.lock?.reason === "Logo check" && r.body.shop.lock.lockedBy === undefined);
    served = await fetchImage(secondLogoUrl);
    check("...and the stored logo is deleted", served.status === 404 && (await Image.countDocuments()) === imagesBeforeLogos);
    r = await req("DELETE", logoUrlFor(), { token: logoOwner.token });
    check("removing again → 200, nothing to do", r.status === 200 && r.body?.shop?.logoUrl === null);
    r = await sendPhoto("POST", logoUrlFor(), { token: adminToken, file: cutOutLogo, filename: "logo.png", type: "image/png" });
    check("locked: an admin can still upload a logo → 200", r.status === 200 && UPLOAD_URL.test(r.body?.shop?.logoUrl || ""));
    r = await req("DELETE", logoUrlFor(), { token: adminToken });
    check("...and remove it → 200", r.status === 200 && r.body?.shop?.logoUrl === null);

    // Two logo uploads for one shop at the same moment: one photo is left.
    const imagesBeforeLogoRace = await Image.countDocuments();
    const logoRace = await Promise.all(
      [1, 2].map(() => sendPhoto("POST", logoUrlFor(logoOther.shop.id), { token: logoOther.token, file: cutOutLogo, filename: "logo.png", type: "image/png" }))
    );
    check(
      "2 logo uploads at once → each 200 or 409 image_changed",
      logoRace.some((x) => x.status === 200) && logoRace.every((x) => x.status === 200 || (x.status === 409 && x.body?.code === "image_changed"))
    );
    const otherAfterRace = await Shop.findById(logoOther.shop._id);
    served = await fetchImage(otherAfterRace?.logoUrl);
    check("...and exactly one logo is stored, the one the shop shows", (await Image.countDocuments()) === imagesBeforeLogoRace + 1 && served.status === 200);
    // ============ Seller report (slice 20.7) ============
    // A report covers a PERIOD the seller picks (Gaza calendar days, both ends
    // included). An order belongs to the day it was PLACED. The orders below
    // are written straight to the database with chosen dates, in March 2025,
    // so nothing else in this file lands in the same days. Each time is
    // written in Gaza time: +02:00 in winter, +03:00 in summer.
    console.log("\nGET /api/seller/reports (seller report, slice 20.7)");

    const repSeller = await User.create({ name: "Report Seller", email: "report.seller@test.com", passwordHash: "x", role: "seller" });
    const repSellerToken = tokenFor(repSeller);
    const repShopA = await Shop.create({ owner: repSeller._id, name: "Report Shop A", phone: "80" });
    const repShopB = await Shop.create({ owner: repSeller._id, name: "Report Shop B", phone: "81" });
    const repOtherSeller = await User.create({ name: "Report Rival", email: "report.rival@test.com", passwordHash: "x", role: "seller" });
    const repOtherShop = await Shop.create({ owner: repOtherSeller._id, name: "Report Rival Shop", phone: "82" });
    const repNoShops = await User.create({ name: "Report Empty", email: "report.empty@test.com", passwordHash: "x", role: "seller" });
    const repNorth = await Area.create({ name: "Report North", nameAr: "شمال التقرير", slug: "report-north" });
    const repSouth = await Area.create({ name: "Report South", nameAr: "جنوب التقرير", slug: "report-south" });
    const repCustomers = [];
    for (const n of [1, 2, 3, 4]) {
      repCustomers.push(await User.create({ name: `Report Customer ${n}`, email: `report.c${n}@test.com`, passwordHash: "x", role: "customer" }));
    }
    const [rc1, rc2, rc3, rc4] = repCustomers;
    const rice = new mongoose.Types.ObjectId();
    const oil = new mongoose.Types.ObjectId();
    const sugar = new mongoose.Types.ObjectId();
    const line = (product, productName, priceAtOrder, quantity) => ({
      listing: new mongoose.Types.ObjectId(), product, productName, productNameAr: productName + " ع", unit: "kg", priceAtOrder, quantity,
    });
    // One order, placed at `when` (written with its Gaza offset).
    const reportOrder = (shop, customer, when, items, extra = {}) => {
      const subtotal = items.reduce((sum, l) => sum + l.priceAtOrder * l.quantity, 0);
      const fee = extra.deliveryFee || 0;
      return new Order({
        shop: shop._id, customer: customer._id, contactPhone: "0599", items, subtotal, total: subtotal + fee,
        createdAt: new Date(when), updatedAt: new Date(when), ...extra,
      }).save({ timestamps: false });
    };
    const deliveryTo = (area, fee) => ({ deliveryMethod: "delivery", deliveryFee: fee, deliveryAddress: { area: area._id, details: "x" } });
    const anOil = () => [line(oil, "Report Oil", 4.5, 1)];

    // Shop A
    await reportOrder(repShopA, rc1, "2025-03-01T23:30:00+02:00", [line(rice, "Report Rice", 10.5, 2), line(oil, "Report Oil", 4.5, 1)], { status: "completed" });
    // 00:30 in Gaza on the 2nd is still the 1st in UTC: it must count on the 2nd.
    await reportOrder(repShopA, rc1, "2025-03-02T00:30:00+02:00", [line(rice, "Report Rice", 10.5, 1)], { status: "completed", ...deliveryTo(repNorth, 5) });
    await reportOrder(repShopA, rc2, "2025-03-03T10:00:00+02:00", [line(oil, "Report Oil", 4.5, 3)], { status: "cancelled", cancelledBy: "customer" });
    await reportOrder(repShopA, rc2, "2025-03-05T10:00:00+02:00", anOil(), { status: "cancelled", cancelledBy: "seller", ...deliveryTo(repSouth, 10) });
    // An order as old ones were stored: no deliveryMethod, no cancelledBy.
    await Order.collection.insertOne({
      shop: repShopA._id, customer: rc3._id, contactPhone: "0599", items: anOil(), subtotal: 4.5, total: 4.5,
      status: "cancelled", createdAt: new Date("2025-03-05T12:00:00+02:00"), updatedAt: new Date("2025-03-05T12:00:00+02:00"),
    });
    await reportOrder(repShopA, rc3, "2025-03-10T23:59:00+02:00", anOil(), { status: "pending", ...deliveryTo(repNorth, 5) });
    // Just outside the period, on both sides. The second one is still the 10th in UTC.
    await reportOrder(repShopA, rc1, "2025-02-28T23:30:00+02:00", [line(rice, "Report Rice", 7, 1)], { status: "completed" });
    await reportOrder(repShopA, rc1, "2025-03-11T00:30:00+02:00", [line(rice, "Report Rice", 9, 1)], { status: "completed" });
    // Shop B. The rice was renamed by then: the report shows the latest name.
    await reportOrder(repShopB, rc1, "2025-03-04T10:00:00+02:00", [line(rice, "Report Rice 1kg", 10, 4), line(sugar, "Report Sugar", 0.1, 3)], {
      status: "completed", ...deliveryTo(repSouth, 10),
    });
    await reportOrder(repShopB, rc2, "2025-03-04T11:00:00+02:00", anOil(), { status: "accepted" });
    await reportOrder(repShopB, rc3, "2025-03-06T10:00:00+02:00", anOil(), { status: "cancelled", cancelledBy: "admin" });
    await reportOrder(repShopB, rc3, "2025-03-07T10:00:00+02:00", anOil(), { status: "delivering", ...deliveryTo(repNorth, 5) });
    // Customer 4: ONE checkout that was split into two orders, one per shop
    // (they share the moment it was placed). That's one visit, not two.
    const rc4PlacedAt = new Date("2025-03-08T12:00:00+02:00");
    for (const shop of [repShopA, repShopB]) {
      await reportOrder(shop, rc4, rc4PlacedAt, anOil(), { statusHistory: [{ status: "pending", at: rc4PlacedAt, by: "customer" }] });
    }
    // Another seller's shop, same days: never in this seller's report.
    await reportOrder(repOtherShop, rc1, "2025-03-02T10:00:00+02:00", [line(rice, "Report Rice", 50, 10)], { status: "completed" });

    const reportUrl = (query) => `/api/seller/reports?${query}`;
    const MARCH = "from=2025-03-01&to=2025-03-10";

    r = await req("GET", reportUrl(MARCH));
    check("no token → 401", r.status === 401);
    r = await req("GET", reportUrl(MARCH), { token: customerToken });
    check("a customer → 403", r.status === 403);
    r = await req("GET", reportUrl(MARCH), { token: adminToken });
    check("an admin → 403 (admins get their own report)", r.status === 403);
    r = await req("GET", reportUrl(`${MARCH}&shop=${repOtherShop.id}`), { token: repSellerToken });
    check("someone else's shop → 403", r.status === 403);
    r = await req("GET", reportUrl(`${MARCH}&shop=abc`), { token: repSellerToken });
    check("an invalid shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");

    r = await req("GET", reportUrl(MARCH), { token: repSellerToken });
    const rep = r.body || {};
    check("all my shops → 200", r.status === 200);
    check(
      "period: from, to, by day, Gaza time",
      rep.period?.from === "2025-03-01" && rep.period.to === "2025-03-10" && rep.period.groupBy === "day" && rep.period.timeZone === "Asia/Gaza"
    );
    check("shop is null when the report covers all my shops", rep.shop === null);
    check("generatedAt says when it was made", typeof rep.generatedAt === "string" && Math.abs(Date.parse(rep.generatedAt) - Date.now()) < 60000);
    check("12 orders placed (only the period, only my shops)", rep.orders?.placed === 12);
    check(
      "counted by status, every status present",
      JSON.stringify(rep.orders?.byStatus) === JSON.stringify({ pending: 3, accepted: 1, ready: 0, delivering: 1, completed: 3, cancelled: 4 })
    );
    check("7 pickup (an old order with no method stored counts as pickup), 5 delivery", rep.orders?.pickup === 7 && rep.orders.delivery === 5);
    check(
      "cancelled: by customer / seller / admin, plus unknown (cancelled before we recorded who)",
      JSON.stringify(rep.cancelled) === JSON.stringify({ byCustomer: 1, bySeller: 1, byAdmin: 1, unknown: 1 })
    );
    check(
      "completed orders: items 76.3 + delivery 15 = 91.3, average 30.43",
      JSON.stringify(rep.completed) === JSON.stringify({ orders: 3, itemsValue: 76.3, deliveryFees: 15, total: 91.3, averageOrder: 30.43 })
    );
    const repDays = rep.timeline || [];
    check("timeline: one row per day, 10 days, in order", repDays.length === 10 && repDays[0]?.date === "2025-03-01" && repDays[9]?.date === "2025-03-10");
    check("23:30 Gaza time on the 1st counts on the 1st", JSON.stringify(repDays[0]) === JSON.stringify({ date: "2025-03-01", placed: 1, completed: 1, completedTotal: 25.5 }));
    check("00:30 Gaza time on the 2nd counts on the 2nd (it was still the 1st in UTC)", repDays[1]?.placed === 1 && repDays[1].completedTotal === 15.5);
    check("a day with no orders is there, with zeros", JSON.stringify(repDays[8]) === JSON.stringify({ date: "2025-03-09", placed: 0, completed: 0, completedTotal: 0 }));
    check("23:59 on the last day counts", repDays[9]?.placed === 1);
    check("the timeline adds up to the orders placed", repDays.reduce((s, d) => s + d.placed, 0) === 12);
    check(
      "products: from completed orders only, most value first",
      JSON.stringify((rep.products || []).map((p) => [p.productName, p.quantity, p.value])) ===
        JSON.stringify([["Report Rice 1kg", 7, 71.5], ["Report Oil", 1, 4.5], ["Report Sugar", 3, 0.3]])
    );
    check(
      "...each with its id, Arabic name and unit",
      rep.products?.[0]?.product === rice.toString() && rep.products[0].productNameAr === "Report Rice 1kg ع" && rep.products[0].unit === "kg"
    );
    check(
      "delivery areas: completed deliveries, with the area's names",
      JSON.stringify((rep.deliveryAreas || []).map((a) => [a.area?.name, a.area?.nameAr, a.orders, a.fees])) ===
        JSON.stringify([["Report South", "جنوب التقرير", 1, 10], ["Report North", "شمال التقرير", 1, 5]])
    );
    check("...their fees add up to the completed delivery fees", (rep.deliveryAreas || []).reduce((s, a) => s + a.fees, 0) === rep.completed?.deliveryFees);
    check(
      "customers: 4, 3 came back (one checkout split over two shops is ONE visit)",
      JSON.stringify(rep.customers) === JSON.stringify({ total: 4, returning: 3 })
    );
    const repText = JSON.stringify(rep);
    check("no customer names, emails or ids in the report", !repText.includes("Report Customer") && !repText.includes("@test.com") && !repText.includes(rc1.id));

    r = await req("GET", reportUrl(`${MARCH}&shop=${repShopA.id}`), { token: repSellerToken });
    check("?shop= one of mine → only that shop", r.status === 200 && r.body?.orders?.placed === 7);
    check("...shop is that shop's id and name", r.body?.shop?._id === repShopA.id && r.body.shop.name === "Report Shop A");
    check(
      "...its own money: 41 from 2 orders, average 20.5",
      JSON.stringify(r.body?.completed) === JSON.stringify({ orders: 2, itemsValue: 36, deliveryFees: 5, total: 41, averageOrder: 20.5 })
    );
    r = await req("GET", reportUrl(`${MARCH}&shop=${repShopB.id}`), { token: repSellerToken });
    check("shop B: 5 orders, 4 customers, only 1 came back", r.body?.orders?.placed === 5 && JSON.stringify(r.body?.customers) === JSON.stringify({ total: 4, returning: 1 }));

    // The edges of a day, one day at a time.
    r = await req("GET", reportUrl("from=2025-02-28&to=2025-02-28"), { token: repSellerToken });
    check("23:30 Gaza time on Feb 28 counts on Feb 28", r.body?.orders?.placed === 1 && r.body.timeline?.length === 1);
    r = await req("GET", reportUrl("from=2025-03-11&to=2025-03-11"), { token: repSellerToken });
    check("00:30 Gaza time on Mar 11 counts on Mar 11", r.body?.orders?.placed === 1 && r.body.timeline?.[0]?.date === "2025-03-11");
    // Summer time: Gaza is 3 hours ahead of UTC, not 2.
    await reportOrder(repShopA, rc1, "2025-07-15T00:30:00+03:00", anOil(), { status: "completed" });
    r = await req("GET", reportUrl("from=2025-07-15&to=2025-07-15"), { token: repSellerToken });
    check("summer time: 00:30 on Jul 15 counts on Jul 15", r.body?.orders?.placed === 1);
    r = await req("GET", reportUrl("from=2025-07-14&to=2025-07-14"), { token: repSellerToken });
    check("...and not on Jul 14 (it was 21:30 on the 14th in UTC)", r.status === 200 && r.body?.orders?.placed === 0);

    // Long periods are grouped by month.
    r = await req("GET", reportUrl("from=2025-01-01&to=2025-03-03"), { token: repSellerToken });
    check("62 days → still by day", r.body?.period?.groupBy === "day" && r.body.timeline?.length === 62);
    r = await req("GET", reportUrl("from=2025-01-01&to=2025-03-31"), { token: repSellerToken });
    check("63 days or more → by month", r.body?.period?.groupBy === "month");
    check(
      "...one row per month, empty months included",
      JSON.stringify(r.body?.timeline) ===
        JSON.stringify([
          { date: "2025-01", placed: 0, completed: 0, completedTotal: 0 },
          { date: "2025-02", placed: 1, completed: 1, completedTotal: 7 },
          { date: "2025-03", placed: 13, completed: 4, completedTotal: 100.3 },
        ])
    );
    r = await req("GET", reportUrl("from=2024-01-01&to=2024-12-31"), { token: repSellerToken });
    check("366 days (a leap year) → 200", r.status === 200 && r.body?.timeline?.length === 12);

    // The default period: the 1st of this month → today, in Gaza.
    const gazaToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Gaza", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    r = await req("GET", "/api/seller/reports", { token: repSellerToken });
    check(
      "no dates → the 1st of this month to today",
      r.status === 200 && r.body?.period?.from === gazaToday.slice(0, 8) + "01" && r.body.period.to === gazaToday && r.body.timeline?.length === Number(gazaToday.slice(8))
    );
    r = await req("GET", reportUrl("to=2025-03-10"), { token: repSellerToken });
    check("only ?to= → from the 1st of that month", r.body?.period?.from === "2025-03-01" && r.body.orders?.placed === 12);
    r = await req("GET", reportUrl(`from=${gazaToday}`), { token: repSellerToken });
    check("only ?from= → up to today", r.status === 200 && r.body?.period?.to === gazaToday);
    r = await req("GET", reportUrl("from=&to="), { token: repSellerToken });
    check("empty dates count as not given", r.status === 200 && r.body?.period?.to === gazaToday);

    // Bad periods → 400 invalid_period.
    for (const [query, why] of [
      ["from=2025-02-30&to=2025-03-10", "a date that doesn't exist"],
      ["from=2025-3-1&to=2025-03-10", "not written YYYY-MM-DD"],
      ["from=yesterday", "not a date at all"],
      ["from=2025-03-10&to=2025-03-01", "from after to"],
      ["from=2024-01-01&to=2025-01-01", "367 days"],
      ["from=2025-01-01", "only from, more than 366 days ago"],
      ["from=2025-03-01&from=2025-03-02", "two from= values"],
    ]) {
      r = await req("GET", reportUrl(query), { token: repSellerToken });
      check(`${why} → 400 invalid_period`, r.status === 400 && r.body?.code === "invalid_period" && typeof r.body.error === "string");
    }

    r = await req("GET", reportUrl(MARCH), { token: tokenFor(repNoShops) });
    check(
      "a seller with no shops → an empty report, not an error",
      r.status === 200 && r.body?.orders?.placed === 0 && r.body.completed?.averageOrder === 0 && r.body.products?.length === 0 &&
        r.body.deliveryAreas?.length === 0 && JSON.stringify(r.body.customers) === JSON.stringify({ total: 0, returning: 0 }) && r.body.timeline?.length === 10
    );
    // ============ Customer report (slice 20.8) ============
    // The same report, about MY orders as a customer: what I ordered, from
    // which shops, and the total of my completed orders. It reuses the orders
    // written for the seller report above (March 2025).
    console.log("\nGET /api/orders/report (customer report, slice 20.8)");

    const myReportUrl = (query) => `/api/orders/report?${query}`;
    const rc1Token = tokenFor(rc1);

    r = await req("GET", myReportUrl(MARCH));
    check("no token → 401", r.status === 401);
    r = await req("GET", myReportUrl(MARCH), { token: repSellerToken });
    check("a seller → 403", r.status === 403);
    r = await req("GET", myReportUrl(MARCH), { token: adminToken });
    check("an admin → 403", r.status === 403);

    // Customer 1, Mar 1–11: two orders at shop A plus one on the 11th, one at
    // shop B, and one at ANOTHER seller's shop (a customer's report covers
    // every shop they bought from).
    r = await req("GET", myReportUrl("from=2025-03-01&to=2025-03-11"), { token: rc1Token });
    const myRep = r.body || {};
    check("→ 200, not read as an order id called 'report'", r.status === 200);
    check("period as in every report", myRep.period?.from === "2025-03-01" && myRep.period.to === "2025-03-11" && myRep.period.groupBy === "day");
    check("generatedAt is there", typeof myRep.generatedAt === "string");
    check(
      "only MY orders: 5 (other customers' orders at the same shops don't count)",
      myRep.orders?.placed === 5 && myRep.orders.byStatus?.completed === 5 && myRep.orders.pickup === 3 && myRep.orders.delivery === 2
    );
    check(
      "the total of my completed orders: items 585.3 + delivery 15 = 600.3, average 120.06",
      JSON.stringify(myRep.completed) === JSON.stringify({ orders: 5, itemsValue: 585.3, deliveryFees: 15, total: 600.3, averageOrder: 120.06 })
    );
    check("nothing cancelled", JSON.stringify(myRep.cancelled) === JSON.stringify({ byCustomer: 0, bySeller: 0, byAdmin: 0, unknown: 0 }));
    check(
      "timeline: the 2nd has two orders from two shops",
      myRep.timeline?.length === 11 && JSON.stringify(myRep.timeline[1]) === JSON.stringify({ date: "2025-03-02", placed: 2, completed: 2, completedTotal: 515.5 })
    );
    // The newest rice order in THIS period is the one on the 11th, which still
    // says "Report Rice", so that's the name shown.
    check(
      "the products I bought, most value first (each with its newest name)",
      JSON.stringify((myRep.products || []).map((p) => [p.productName, p.quantity, p.value])) ===
        JSON.stringify([["Report Rice", 18, 580.5], ["Report Oil", 1, 4.5], ["Report Sugar", 3, 0.3]])
    );
    check(
      "shops: where I bought, sorted by total (B before A, though A had more orders)",
      JSON.stringify((myRep.shops || []).map((s) => [s.shop?.name, s.orders, s.completedTotal])) ===
        JSON.stringify([["Report Rival Shop", 1, 500], ["Report Shop B", 1, 50.3], ["Report Shop A", 3, 50]])
    );
    check("...each shop with its id", myRep.shops?.[0]?.shop?._id === repOtherShop.id && Object.keys(myRep.shops[0].shop).sort().join() === "_id,name");
    check(
      "no seller-only parts (no delivery areas, no customer counts, no shop)",
      !("deliveryAreas" in myRep) && !("customers" in myRep) && !("shop" in myRep)
    );

    // Customer 2: nothing completed. Shops still show up (with 0), most
    // orders first when the totals tie.
    r = await req("GET", myReportUrl(MARCH), { token: tokenFor(rc2) });
    check(
      "a customer whose orders were cancelled or are still open",
      r.body?.orders?.placed === 3 && JSON.stringify(r.body.cancelled) === JSON.stringify({ byCustomer: 1, bySeller: 1, byAdmin: 0, unknown: 0 }) &&
        r.body.completed?.total === 0 && r.body.completed.averageOrder === 0 && r.body.products?.length === 0
    );
    check(
      "...shops with no completed order still listed, ties by number of orders",
      JSON.stringify((r.body?.shops || []).map((s) => [s.shop?.name, s.orders, s.completedTotal])) ===
        JSON.stringify([["Report Shop A", 2, 0], ["Report Shop B", 1, 0]])
    );
    r = await req("GET", myReportUrl(MARCH), { token: customerToken });
    check("a customer with no orders in the period → an empty report", r.status === 200 && r.body?.orders?.placed === 0 && r.body.shops?.length === 0);
    r = await req("GET", "/api/orders/report", { token: rc1Token });
    check("no dates → this month so far", r.status === 200 && r.body?.period?.to === gazaToday);
    r = await req("GET", myReportUrl("from=2025-03-10&to=2025-03-01"), { token: rc1Token });
    check("a bad period → 400 invalid_period", r.status === 400 && r.body?.code === "invalid_period");
    // ============ Admin report (slice 20.9) ============
    // The seller report's shape for the WHOLE marketplace (or one shop with
    // ?shop=), plus the top 20 shops of the period. Same March 2025 orders.
    console.log("\nGET /api/admin/reports (admin report, slice 20.9)");

    const adminReportUrl = (query) => `/api/admin/reports?${query}`;
    const MARCH_TO_11 = "from=2025-03-01&to=2025-03-11";

    r = await req("GET", adminReportUrl(MARCH_TO_11));
    check("no token → 401", r.status === 401);
    r = await req("GET", adminReportUrl(MARCH_TO_11), { token: repSellerToken });
    check("a seller → 403", r.status === 403);
    r = await req("GET", adminReportUrl(MARCH_TO_11), { token: rc1Token });
    check("a customer → 403", r.status === 403);
    r = await req("GET", adminReportUrl(`${MARCH_TO_11}&shop=abc`), { token: adminToken });
    check("an invalid shop id → 400", r.status === 400 && r.body?.error === "Invalid shop id");
    r = await req("GET", adminReportUrl(`${MARCH_TO_11}&shop=${FAKE_ID}`), { token: adminToken });
    check("an unknown shop → 404", r.status === 404 && r.body?.error === "Shop not found");
    r = await req("GET", adminReportUrl("from=2025-03-10&to=2025-03-01"), { token: adminToken });
    check("a bad period → 400 invalid_period", r.status === 400 && r.body?.code === "invalid_period");

    r = await req("GET", adminReportUrl(MARCH_TO_11), { token: adminToken });
    const siteRep = r.body || {};
    check("the whole marketplace → 200, shop null", r.status === 200 && siteRep.shop === null && siteRep.period?.to === "2025-03-11");
    check(
      "every shop's orders: 14 (both of the seller's shops + the rival shop)",
      siteRep.orders?.placed === 14 &&
        JSON.stringify(siteRep.orders.byStatus) === JSON.stringify({ pending: 3, accepted: 1, ready: 0, delivering: 1, completed: 5, cancelled: 4 }) &&
        siteRep.orders.pickup === 9 && siteRep.orders.delivery === 5
    );
    check("cancelled, by who", JSON.stringify(siteRep.cancelled) === JSON.stringify({ byCustomer: 1, bySeller: 1, byAdmin: 1, unknown: 1 }));
    check(
      "completed: 600.3 from 5 orders",
      JSON.stringify(siteRep.completed) === JSON.stringify({ orders: 5, itemsValue: 585.3, deliveryFees: 15, total: 600.3, averageOrder: 120.06 })
    );
    check("timeline, products, delivery areas: the seller report's parts", siteRep.timeline?.length === 11 && siteRep.products?.[0]?.quantity === 18 && siteRep.deliveryAreas?.length === 2);
    check(
      "customers: 4, 3 came back (the checkout split over two shops is still one visit)",
      JSON.stringify(siteRep.customers) === JSON.stringify({ total: 4, returning: 3 })
    );
    check(
      "shops: the period's shops by total",
      JSON.stringify((siteRep.shops || []).map((s) => [s.shop?.name, s.orders, s.completedTotal])) ===
        JSON.stringify([["Report Rival Shop", 1, 500], ["Report Shop B", 5, 50.3], ["Report Shop A", 8, 50]])
    );
    check("no customer names or emails", !JSON.stringify(siteRep).includes("Report Customer") && !JSON.stringify(siteRep).includes("@test.com"));

    r = await req("GET", adminReportUrl(`${MARCH_TO_11}&shop=${repShopA.id}`), { token: adminToken });
    check("?shop= narrows it to one shop", r.status === 200 && r.body?.orders?.placed === 8 && r.body.shop?._id === repShopA.id && r.body.shop.name === "Report Shop A");
    check(
      "...the same numbers the seller sees for that shop",
      JSON.stringify(r.body?.completed) === JSON.stringify({ orders: 3, itemsValue: 45, deliveryFees: 5, total: 50, averageOrder: 16.67 })
    );
    check("...and no shops list (it's one shop)", r.status === 200 && !("shops" in r.body));
    const sellerSideA = await req("GET", reportUrl(`${MARCH_TO_11}&shop=${repShopA.id}`), { token: repSellerToken });
    const sameAsSeller = (body) => JSON.stringify({ ...body, generatedAt: null });
    check("...identical to the seller's own report for that shop (apart from generatedAt)", sameAsSeller(sellerSideA.body) === sameAsSeller(r.body));
    r = await req("GET", adminReportUrl(`${MARCH_TO_11}&shop=${repOtherShop.id}`), { token: adminToken });
    check("an admin may pick ANY shop", r.status === 200 && r.body?.orders?.placed === 1);

    // At most 20 shops: 21 shops with one order each, worth 1 to 21.
    const topShops = await Shop.insertMany(
      Array.from({ length: 21 }, (_, i) => ({ owner: repOtherSeller._id, name: `Top Shop ${String(i + 1).padStart(2, "0")}`, phone: "83" }))
    );
    const mayDay = new Date("2025-05-01T12:00:00+03:00");
    await Order.collection.insertMany(
      topShops.map((shop, i) => ({
        shop: shop._id, customer: rc1._id, contactPhone: "0599", items: [line(oil, "Report Oil", i + 1, 1)],
        subtotal: i + 1, total: i + 1, status: "completed", createdAt: mayDay, updatedAt: mayDay,
      }))
    );
    r = await req("GET", adminReportUrl("from=2025-05-01&to=2025-05-01"), { token: adminToken });
    check("21 shops in the period → the top 20", r.body?.orders?.placed === 21 && r.body.shops?.length === 20);
    check(
      "...biggest total first, the smallest one left out",
      r.body?.shops?.[0]?.shop?.name === "Top Shop 21" && r.body.shops[0].completedTotal === 21 && r.body.shops[19]?.completedTotal === 2
    );

    r = await req("GET", "/api/admin/reports", { token: adminToken });
    check("no dates → this month so far", r.status === 200 && r.body?.period?.to === gazaToday && Array.isArray(r.body.shops));
  } finally {
    console.error = originalError;
    if (failed > 0 && errorLog.length) {
      console.log("\n--- server error log ---");
      errorLog.forEach((a) => originalError(...a));
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
