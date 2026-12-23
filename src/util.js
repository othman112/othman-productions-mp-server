// Small shared helpers: room codes, ids, rate limiting, JSON parsing, cookies, HTML pages.
"use strict";
const crypto = require("crypto");

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";      // no I / O (look like 1 / 0)
const CODE_RE = /^[A-Z]{4,6}$/;
const GAME_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

function newCode(len = 4) {
  let s = "";
  for (let i = 0; i < len; i++) s += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
  return s;
}

function newKey() {
  return crypto.randomBytes(18).toString("base64url");
}

// Token bucket per connection: msgs per second with a burst, plus a byte budget per minute.
class RateLimiter {
  constructor(perSec, burst, bytesPerMin) {
    this.perSec = perSec;
    this.burst = burst;
    this.tokens = burst;
    this.bytesPerMin = bytesPerMin;
    this.bytes = 0;
    this.t = Date.now();
    this.minute = Date.now();
  }
  // true = allowed
  take(bytes) {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.t) / 1000) * this.perSec);
    this.t = now;
    if (now - this.minute >= 60000) { this.minute = now; this.bytes = 0; }
    if (this.tokens < 1) return false;
    if (this.bytes + bytes > this.bytesPerMin) return false;
    this.tokens -= 1;
    this.bytes += bytes;
    return true;
  }
}

function parseJson(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch (e) {
    return null;
  }
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Small Arabic page for "room closed", "join with the QR" etc.
function page(res, code, title, text) {
  const body = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Othman Productions</title>` +
    `<style>body{font-family:system-ui,sans-serif;background:#fff8ef;color:#2b2350;text-align:center;padding:40px 20px}` +
    `h1{color:#8a5cff}</style></head><body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`;
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

module.exports = { CODE_LETTERS, CODE_RE, GAME_RE, newCode, newKey, RateLimiter, parseJson, cookies, esc, page };
