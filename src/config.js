// Othman Productions Multiplayer Server: limits and settings (environment variables override).
// Tuned for Render's free tier (0.1 CPU, 512 MB RAM, one process, sleeps after 15 min without traffic).
"use strict";

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);

module.exports = {
  PORT: num("PORT", 8080),
  // Only these game ids are served (comma list); empty = every module in games/. A game that moves to its own
  // dedicated server runs this same code with GAMES=<its id>.
  GAMES: (env.GAMES || "").split(",").map((s) => s.trim()).filter(Boolean),
  // Extra module folder (tests load their fixture games from here). Never set in production.
  EXTRA_GAMES_DIR: env.EXTRA_GAMES_DIR || "",
  MAX_ROOMS_TOTAL: num("MAX_ROOMS_TOTAL", 60),
  ROOM_IDLE_MS: num("ROOM_IDLE_MS", 30 * 60 * 1000),       // no traffic this long -> room closed
  HOST_GRACE_MS: num("HOST_GRACE_MS", 2 * 60 * 1000),      // host link lost: room kept this long for it to come back
  PLAYER_GRACE_MS: num("PLAYER_GRACE_MS", 2 * 60 * 1000),  // authoritative games: a dropped player's seat is kept
  SWEEP_MS: num("SWEEP_MS", 15 * 1000),
  HEARTBEAT_MS: num("HEARTBEAT_MS", 30 * 1000),
  HTTP_WAIT_MS: num("HTTP_WAIT_MS", 20 * 1000),
  MAX_HTTP_BODY: num("MAX_HTTP_BODY", 6 * 1024 * 1024),
  ROOM_CACHE_BYTES: num("ROOM_CACHE_BYTES", 8 * 1024 * 1024),     // per room: static page files kept to save phone upload
  TOTAL_CACHE_BYTES: num("TOTAL_CACHE_BYTES", 64 * 1024 * 1024),
  MAX_WS_MESSAGE: num("MAX_WS_MESSAGE", 16 * 1024 * 1024),
  // per player connection: token bucket of messages and a byte budget per minute
  RATE_MSGS_PER_SEC: num("RATE_MSGS_PER_SEC", 20),
  RATE_BURST: num("RATE_BURST", 40),
  RATE_BYTES_PER_MIN: num("RATE_BYTES_PER_MIN", 24 * 1024 * 1024),
  VERSION: "1.0.0",
};
