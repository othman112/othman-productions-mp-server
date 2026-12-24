'use strict';
// Text helpers: room codes, player names, excuses. Pure functions, no I/O.

const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 4;
const NAME_MAX = 20;
const EXCUSE_MAX = 140;

// C0/C1 control chars except "\n", plus line/paragraph separators and bidi
// embedding/override/isolate controls (display spoofing). LRM/RLM/ZWJ/ZWNJ stay.
// (Built from code points so no raw separator characters end up in this source file.)
const STRIP_RE = new RegExp('[\\x00-\\x09\\x0B-\\x1F\\x7F-\\x9F' + [0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff].map((c) => '\\' + 'u' + c.toString(16).padStart(4, '0')).reduce((s, e, i) => s + ([3, 5].includes(i) ? '-' : '') + e, '') + ']', 'g');

function codePoints(s) {
  return [...s].length;
}

/** Normalise a room code typed by a user. Returns the upper-case code or null. */
function normalizeCode(input) {
  if (typeof input !== 'string') return null;
  const code = input.trim().toUpperCase();
  if (code.length !== CODE_LENGTH) return null;
  for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return null;
  return code;
}

/** Random room code from the alphabet. `randInt(n)` returns 0..n-1. */
function randomCode(randInt) {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[randInt(CODE_ALPHABET.length)];
  return s;
}

/** Player name: single line, trimmed, inner whitespace collapsed, 1..20 code points. Returns string or null. */
function cleanName(input) {
  if (typeof input !== 'string') return null;
  const s = input.normalize('NFC').replace(/\r\n?|\n/g, ' ').replace(STRIP_RE, '').replace(/\s+/g, ' ').trim();
  const n = codePoints(s);
  if (n < 1 || n > NAME_MAX) return null;
  return s;
}

/** Key used for case-insensitive uniqueness of names. */
function nameKey(name) {
  return name.normalize('NFC').toLocaleLowerCase('en-US');
}

/** Excuse text: trimmed, control chars stripped (newline kept, max one blank line), 1..140 code points. Returns string or null. */
function cleanExcuse(input) {
  if (typeof input !== 'string') return null;
  const s = input
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(STRIP_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const n = codePoints(s);
  if (n < 1 || n > EXCUSE_MAX) return null;
  return s;
}

module.exports = {
  CODE_ALPHABET, CODE_LENGTH, NAME_MAX, EXCUSE_MAX,
  codePoints, normalizeCode, randomCode, cleanName, nameKey, cleanExcuse,
};
