// The REPORTS, written ONCE: the reports' version of utils/statsQueries.js.
//
// A dashboard card answers "how am I doing lately?". A report answers "what
// happened between THIS day and THAT day?", for a period the user picks, so it
// can be printed or saved as a PDF (the frontend does that; the server only
// sends numbers).
//
// Like the dashboard numbers, every function takes a `filter`:
//   seller   → { shop: { $in: myShopIds } } or { shop: oneOfMyShops }
//   customer → { customer: me }
//   admin    → {} or { shop: anyShop }
// so the three reports can never count the same thing in different ways.
//
// THE ONE RULE: an order belongs to the period it was PLACED in (its
// `createdAt`), and the report shows what has happened to it since. The
// dashboard cards count money by the day an order was COMPLETED instead, so
// the two can show different numbers for the same days. That's on purpose.
const Order = require("../models/Order");
const Area = require("../models/Area");
const Shop = require("../models/Shop");
const { ORDER_STATUSES, money } = require("./orderQueries");
const { GAZA_TZ, startOfGazaDate, gazaDateText } = require("./gazaTime");

// The longest period one report may cover (a leap year).
const MAX_PERIOD_DAYS = 366;
// Up to this many days the timeline has one row per day; longer periods get one
// row per month (a chart with 300 bars is unreadable).
const MAX_DAILY_DAYS = 62;
// The products list is cut off here, so a big shop's report stays printable.
const MAX_REPORT_PRODUCTS = 100;
// The same for the list of shops (the customer's "where I buy", the admin's
// top shops).
const MAX_REPORT_SHOPS = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

// --- The period ---------------------------------------------------------------
// Calendar sums ("how many days from Mar 1 to Mar 10?") are done on plain day
// numbers. Date.UTC turns a date into milliseconds with no time zone involved,
// so dividing by one day gives a whole number for every calendar date: Mar 10
// is exactly 9 more than Mar 1. Time zones only matter later, when a date
// becomes the instant it starts in Gaza.
function dayNumber(text) {
  const [year, month, day] = text.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}
function dateOfDayNumber(n) {
  // toISOString is "2025-03-10T00:00:00.000Z"; the first 10 letters are the date.
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

// Is this text a REAL calendar date written as YYYY-MM-DD? The pattern alone
// would accept "2025-02-30", so we also build the date and check it didn't
// roll over (Date.UTC turns Feb 30 into Mar 2 without complaining).
function isDateText(text) {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return false;
  }
  return dateOfDayNumber(dayNumber(text)) === text;
}

function periodProblem(message) {
  return { problem: { status: 400, code: "invalid_period", message } };
}

// Reads ?from=&to= into a period. Returns { problem } or { period, range }:
//   period → what the reply shows: { from, to, groupBy, timeZone }
//   range  → the instants to search between: start (included), end (excluded)
//
// Both dates are optional. `to` defaults to today in Gaza, and `from` to the
// 1st of `to`'s month: "this month so far". An empty ?from= counts as not
// given, like ?shop= elsewhere.
function parsePeriod(query, now = new Date()) {
  for (const name of ["from", "to"]) {
    // ?from=a&from=b arrives as an array, which isDateText refuses too.
    if (query[name] && !isDateText(query[name])) {
      return periodProblem(`"${name}" must be a real date written as YYYY-MM-DD, e.g. 2026-12-01`);
    }
  }
  const to = query.to || gazaDateText(now);
  const from = query.from || `${to.slice(0, 8)}01`;

  const days = dayNumber(to) - dayNumber(from) + 1; // both ends included
  if (days < 1) {
    return periodProblem('"from" must not be after "to"');
  }
  if (days > MAX_PERIOD_DAYS) {
    return periodProblem(`A report covers at most ${MAX_PERIOD_DAYS} days`);
  }

  return {
    period: { from, to, groupBy: days <= MAX_DAILY_DAYS ? "day" : "month", timeZone: GAZA_TZ },
    range: {
      start: startOfGazaDate(from),
      // The END is the start of the day AFTER `to`, so all of `to` counts,
      // up to 23:59:59 in Gaza.
      end: startOfGazaDate(dateOfDayNumber(dayNumber(to) + 1)),
    },
  };
}

// Every row the timeline must have, in order: "2025-03-01", "2025-03-02", …
// or, by month, "2025-01", "2025-02", … Days with no orders still get a row,
// so a chart has no gaps.
function timelineDates({ from, to, groupBy }) {
  const dates = [];
  if (groupBy === "day") {
    for (let n = dayNumber(from); n <= dayNumber(to); n++) {
      dates.push(dateOfDayNumber(n));
    }
    return dates;
  }
  let [year, month] = from.split("-").map(Number);
  const [lastYear, lastMonth] = to.split("-").map(Number);
  while (year < lastYear || (year === lastYear && month <= lastMonth)) {
    dates.push(`${year}-${String(month).padStart(2, "0")}`);
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  return dates;
}

// --- The parts of a report --------------------------------------------------
// Each part takes `match`: the caller's filter + "placed in the period".

// How cancellations are recorded (Order.cancelledBy) → the report's key.
// Orders cancelled before Step 19 have nothing stored: those are "unknown".
const CANCELLED_KEYS = { customer: "byCustomer", seller: "bySeller", admin: "byAdmin" };

// The `orders`, `cancelled` and `completed` sections, from ONE question to the
// database: "group the orders by their KIND and add each group up". A kind is
// a status + pickup/delivery + who cancelled, so the answer is a handful of
// rows like
//   { _id: { status: "completed", method: "delivery", cancelledBy: null },
//     count: 2, itemsValue: 51, deliveryFees: 15, total: 66 }
// and the three sections are added up from those rows in plain JavaScript.
//
// $ifNull fills in what older orders never stored: orders from before Step 13
// have no deliveryMethod (they were all pickups, the field's default), and
// orders from before Step 19 have no cancelledBy.
async function orderSummary(match) {
  const rows = await Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          status: "$status",
          method: { $ifNull: ["$deliveryMethod", "pickup"] },
          cancelledBy: { $ifNull: ["$cancelledBy", null] },
        },
        count: { $sum: 1 },
        itemsValue: { $sum: "$subtotal" },
        deliveryFees: { $sum: { $ifNull: ["$deliveryFee", 0] } },
        total: { $sum: "$total" },
      },
    },
  ]);

  const orders = {
    placed: 0,
    // Every status, even with 0 orders, so the frontend always gets all six.
    byStatus: Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])),
    pickup: 0,
    delivery: 0,
  };
  const cancelled = { byCustomer: 0, bySeller: 0, byAdmin: 0, unknown: 0 };
  const completed = { orders: 0, itemsValue: 0, deliveryFees: 0, total: 0, averageOrder: 0 };

  for (const row of rows) {
    const { status, method, cancelledBy } = row._id;
    orders.placed += row.count;
    orders.byStatus[status] += row.count;
    orders[method] += row.count;
    if (status === "cancelled") {
      cancelled[CANCELLED_KEYS[cancelledBy] || "unknown"] += row.count;
    }
    // The money counts COMPLETED orders only: what was actually handed over.
    if (status === "completed") {
      completed.orders += row.count;
      completed.itemsValue += row.itemsValue;
      completed.deliveryFees += row.deliveryFees;
      completed.total += row.total;
    }
  }

  // money() rounds to 2 decimals: adding up prices like 0.1 can leave computer
  // leftovers such as 0.30000000000000004.
  completed.itemsValue = money(completed.itemsValue);
  completed.deliveryFees = money(completed.deliveryFees);
  completed.averageOrder = completed.orders > 0 ? money(completed.total / completed.orders) : 0;
  completed.total = money(completed.total);

  return { orders, cancelled, completed };
}

// The timeline: per day (or month) placed, how many orders were placed, how
// many of those are completed now, and their total.
//
// NEW CONCEPT: $dateToString with a timezone. MongoDB writes each order's
// createdAt as GAZA calendar text ("2025-03-01"), and $group makes one row per
// text. So an order placed at 00:30 on the 2nd in Gaza counts on the 2nd, even
// though UTC still says 22:30 on the 1st. MongoDB knows Gaza's summer-time
// rules itself, so there is no hard-coded "+2"/"+3" here either. (Checked: for
// 2024–2027 MongoDB and Node agree on Gaza's date at every quarter hour.)
//
// $cond is an if/else inside the database: add 1 (or the total) only when the
// order is completed, else add 0.
async function timeline(match, period) {
  const isCompleted = { $eq: ["$status", "completed"] };
  const rows = await Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          $dateToString: {
            format: period.groupBy === "day" ? "%Y-%m-%d" : "%Y-%m",
            date: "$createdAt",
            timezone: GAZA_TZ,
          },
        },
        placed: { $sum: 1 },
        completed: { $sum: { $cond: [isCompleted, 1, 0] } },
        completedTotal: { $sum: { $cond: [isCompleted, "$total", 0] } },
      },
    },
  ]);

  // Only the days that HAD orders came back. Start from a zero row for every
  // day of the period and fill in the ones we got.
  const byDate = new Map(rows.map((row) => [row._id, row]));
  return timelineDates(period).map((date) => {
    const row = byDate.get(date);
    return {
      date,
      placed: row ? row.placed : 0,
      completed: row ? row.completed : 0,
      completedTotal: row ? money(row.completedTotal) : 0,
    };
  });
}

// The products sold: every line of every COMPLETED order, added up per
// product, most value first. Value = the frozen price × quantity, so it still
// works after a listing was deleted or its price changed.
//
// $unwind turns one order with 3 lines into 3 documents (as in the dashboard's
// top products). Sorting the orders newest first beforehand makes $first pick
// each product's NEWEST name, in case it was renamed during the period.
async function productsSold(match) {
  const rows = await Order.aggregate([
    { $match: { ...match, status: "completed" } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $unwind: "$items" },
    {
      $group: {
        _id: "$items.product",
        productName: { $first: "$items.productName" },
        productNameAr: { $first: "$items.productNameAr" },
        unit: { $first: "$items.unit" },
        quantity: { $sum: "$items.quantity" },
        value: { $sum: { $multiply: ["$items.priceAtOrder", "$items.quantity"] } },
      },
    },
    // The product id breaks ties, so the list never wobbles between requests.
    { $sort: { value: -1, quantity: -1, _id: 1 } },
    { $limit: MAX_REPORT_PRODUCTS },
  ]);
  return rows.map((row) => ({
    product: row._id,
    productName: row.productName,
    productNameAr: row.productNameAr,
    unit: row.unit,
    quantity: row.quantity,
    value: money(row.value),
  }));
}

// Where the COMPLETED deliveries went, per area, with the fees. Only completed
// ones, like the money above: a fee is only collected when the order arrives.
// So these fees always add up to `completed.deliveryFees`.
async function deliveryAreas(match) {
  const rows = await Order.aggregate([
    { $match: { ...match, status: "completed", deliveryMethod: "delivery" } },
    {
      $group: {
        _id: "$deliveryAddress.area",
        orders: { $sum: 1 },
        fees: { $sum: "$deliveryFee" },
      },
    },
    { $sort: { orders: -1, fees: -1, _id: 1 } },
  ]);

  // The area names, in ONE extra query for all the areas at once. Areas are
  // never deleted (an admin can only hide one), so every id is found.
  const areas = await Area.find({ _id: { $in: rows.map((row) => row._id) } }).select("name nameAr");
  const areaById = new Map(areas.map((area) => [area._id.toString(), area]));
  return rows.map((row) => ({
    area: areaById.get(String(row._id)) || { _id: row._id },
    orders: row.orders,
    fees: money(row.fees),
  }));
}

// How many customers ordered in the period, and how many came back. COUNTS
// ONLY: the user decided a seller's report never lists customers' names.
//
// "Came back" = checked out on 2 or more separate occasions. Counting ORDERS
// would be wrong: one checkout from a cart with two shops makes two orders
// (one per shop), but it's still one visit. Every order of one checkout
// carries the same moment in its first history entry (statusHistory.at), so
// we count the different moments. Orders from before Step 19 have no history:
// their createdAt stands in.
//
// NEW CONCEPT: two $group stages in a row. The first makes one row per
// customer ({ checkouts: [moment, moment] }; $addToSet keeps each moment
// once). The second squashes those rows into one, counting the customers and
// those with 2+ checkouts.
async function customerCounts(match) {
  const [row] = await Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: "$customer",
        checkouts: {
          $addToSet: { $ifNull: [{ $arrayElemAt: ["$statusHistory.at", 0] }, "$createdAt"] },
        },
      },
    },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        returning: { $sum: { $cond: [{ $gte: [{ $size: "$checkouts" }, 2] }, 1, 0] } },
      },
    },
  ]);
  return { total: row ? row.total : 0, returning: row ? row.returning : 0 };
}

// The shops in the period, with how many orders each got and the total of its
// completed orders, biggest total first. For a customer: "where I buy most";
// for an admin: the busiest shops in the marketplace.
//
// Every order counts in `orders`, cancelled ones too, like `orders.placed`;
// only the money is limited to completed orders. When totals tie (a customer
// whose orders were all cancelled: every total is 0), more orders come first.
async function shopTotals(match) {
  const rows = await Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: "$shop",
        orders: { $sum: 1 },
        completedTotal: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, "$total", 0] } },
      },
    },
    { $sort: { completedTotal: -1, orders: -1, _id: 1 } },
    { $limit: MAX_REPORT_SHOPS },
  ]);

  // The shops' CURRENT names, in one query. A closed or locked shop is still
  // named: these orders really were placed there.
  const shops = await Shop.find({ _id: { $in: rows.map((row) => row._id) } }).select("name");
  const shopById = new Map(shops.map((shop) => [shop._id.toString(), shop]));
  return rows.map((row) => ({
    shop: shopById.get(String(row._id)) || { _id: row._id },
    orders: row.orders,
    completedTotal: money(row.completedTotal),
  }));
}

// The parts that only SOME reports have, by name. A report asks for the ones
// it needs (seller: deliveryAreas + customers; customer: shops; admin: all
// three, or the seller's two for one shop).
const EXTRA_PARTS = { deliveryAreas, customers: customerCounts, shops: shopTotals };

// --- What the report endpoints call -----------------------------------------
// `filter` says WHOSE orders, `parsed` is what parsePeriod returned, `extras`
// lists the extra parts wanted. Every part is its own question to the
// database, all asked at the same time (Promise.all), like the dashboard.
//
// The { shop, createdAt } and { customer, createdAt } indexes on Order already
// serve these queries: "this shop's (or customer's) orders between two dates".
async function buildOrderReport(filter, { period, range }, extras = []) {
  const match = { ...filter, createdAt: { $gte: range.start, $lt: range.end } };

  const [summary, days, products, ...extraResults] = await Promise.all([
    orderSummary(match),
    timeline(match, period),
    productsSold(match),
    ...extras.map((name) => EXTRA_PARTS[name](match)),
  ]);

  const report = { ...summary, timeline: days, products };
  extras.forEach((name, i) => {
    report[name] = extraResults[i];
  });
  return report;
}

module.exports = {
  parsePeriod,
  buildOrderReport,
  MAX_PERIOD_DAYS,
  MAX_DAILY_DAYS,
  MAX_REPORT_PRODUCTS,
  MAX_REPORT_SHOPS,
};
