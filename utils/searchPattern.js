// Builds the pattern EVERY search in Bastah uses: the shop, product and global
// search, and the admin lists' ?q. Given what someone typed, it returns a regex
// that finds names CONTAINING it, ignoring capitals and Arabic spelling
// variants. Returns null when there's nothing to search for.
//
// WHY: Arabic has letters people write in more than one way, and a plain regex
// compares letters exactly. Most people type "اطفال" with no hamza, so a
// product saved as "أطفال" was never found. The same goes for ه written for ة,
// ي for ى, and vowel marks (harakat) typed in the search or saved in a name.
//
// HOW: we don't change any stored data. Instead, each letter of the search
// becomes a small "any of these" group in the regex:
//   "اطفال"  →  [اأإآٱ] ط ف [اأإآٱ] ل   (spaces added here only to read it)
// so it matches "أطفال", "اطفال" and "إطفال" alike. And between every two
// letters we allow any number of vowel marks, so "عسل" also finds "عسلٌ".
//
// Because nothing is stored differently, there is nothing to update in the
// database: old and new products are searched the same way.

const escapeRegex = require("./escapeRegex");

// Letters that people use in place of each other. Each string is ONE group:
// typing any letter of a group matches every letter in it.
const LETTER_GROUPS = [
  "اأإآٱ", // alef, with or without a hamza or madda
  "ةه", // taa marbuta and haa (حقيبة / حقيبه)
  "يىئ", // yaa, alef maqsura, yaa with hamza (حلوى / حلوي)
  "وؤ", // waw, with or without a hamza
];

// Vowel marks (fatha, damma, kasra, tanween, shadda, sukun, ...), the small
// alef above a letter, and the tatweel stretch "ـ". They never change which
// word it is, so we drop them from the search and skip them in the names.
//
// NOTE the SINGLE backslashes: in a normal JS string "ً" IS the mark
// character itself, so the regex we send contains the real characters. We
// can't send the "ً" notation (double backslash) instead, because
// MongoDB's regex engine doesn't understand it and rejects the whole search.
const MARKS = "ً-ٰٟـ";
const MARKS_IN_TEXT = new RegExp(`[${MARKS}]`, "g");
const OPTIONAL_MARKS = `[${MARKS}]*`;

function searchPattern(text) {
  // 1. Clean what was typed: drop the vowel marks, trim the ends.
  const cleaned = typeof text === "string" ? text.replace(MARKS_IN_TEXT, "").trim() : "";
  if (!cleaned) return null;

  // 2. Turn each character into its piece of the pattern.
  const pieces = [];
  for (const char of cleaned) {
    if (/\s/.test(char)) {
      // A run of spaces matches one or more spaces, so a double space typed by
      // accident still finds the name. (Add it once per run, not per space.)
      if (pieces[pieces.length - 1] !== "\\s+") pieces.push("\\s+");
      continue;
    }
    const group = LETTER_GROUPS.find((letters) => letters.includes(char));
    // A variant letter becomes its whole group; anything else is matched
    // literally, with escapeRegex making "(" or "+" harmless as before.
    pieces.push(group ? `[${group}]` : escapeRegex(char));
  }

  // 3. Allow vowel marks between any two pieces, and ignore capitals ("i").
  return new RegExp(pieces.join(OPTIONAL_MARKS), "i");
}

// The WHOLE text must match, start to end, with the same letter rules as
// searchPattern (capitals, extra spaces, Arabic letter variants, vowel marks).
// Used to refuse a product whose name already exists (Step 20.3): "sugar  1KG"
// equals "Sugar 1kg", but "Brown Sugar 1kg" does not.
//   ^ and $ = "the text starts here" and "the text ends here", so nothing may
//   come before or after. OPTIONAL_MARKS before the $ allows vowel marks after
//   the LAST letter too (searchPattern only allows them BETWEEN letters), so
//   "عسل" equals a stored "عسلٌ".
// Returns null when there's no text.
function exactPattern(text) {
  const pattern = searchPattern(text);
  if (!pattern) return null;
  return new RegExp(`^${pattern.source}${OPTIONAL_MARKS}$`, "i");
}

// At most this many words count in a search. Each word costs a few small
// lookups (Step 19.9), so a pasted paragraph can't turn into hundreds.
const MAX_WORDS = 5;

// Splits what was typed into WORDS, one pattern each (Step 19.9), so the
// product and shop searches can match the words in any order: "bottle water"
// finds "Water Bottle", and "kids car" finds "Kids' Toy Car" (a word may be
// skipped).
//   - vowel marks are dropped first, exactly like searchPattern;
//   - a word typed twice counts once ("bottle Bottle" = "bottle");
//   - only the first MAX_WORDS words are used.
// Returns [] when there's nothing to search for.
//
// Used ONLY by the product and shop searches. The admin lists' ?q and the
// category search still match the whole text as one phrase.
function searchWords(text) {
  const cleaned = typeof text === "string" ? text.replace(MARKS_IN_TEXT, "").trim() : "";
  if (!cleaned) return [];

  const unique = [...new Set(cleaned.split(/\s+/).map((word) => word.toLowerCase()))];
  return unique.slice(0, MAX_WORDS).map(searchPattern);
}

// The main export stays the function itself, so every existing
// `require("./searchPattern")` keeps working; searchWords rides along on it.
module.exports = searchPattern;
module.exports.searchWords = searchWords;
module.exports.exactPattern = exactPattern;
module.exports.MAX_WORDS = MAX_WORDS;
