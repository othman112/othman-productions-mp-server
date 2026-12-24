// Game registry: every file in games/ is one game module (see docs/ADDING_A_GAME.md). Each game has a unique id
// (lowercase, digits, dashes); rooms of different games never see each other.
"use strict";
const fs = require("fs");
const path = require("path");
const cfg = require("./config");
const { GAME_RE } = require("./util");

const TYPES = ["relay", "authoritative", "mounted"];

function check(m, file) {
  const where = `game module ${file}`;
  if (!m || typeof m !== "object") throw new Error(`${where}: must export an object`);
  if (!GAME_RE.test(String(m.id || ""))) throw new Error(`${where}: id must be 2-32 chars of a-z 0-9 -`);
  if (!TYPES.includes(m.type)) throw new Error(`${where}: type must be one of ${TYPES.join(", ")}`);
  if (!(m.maxPlayers > 0)) throw new Error(`${where}: maxPlayers must be > 0`);
  if (m.type === "mounted") {
    // A complete game server of its own (rooms, rules, guest page) served under /v1/<id>/ (see docs/ADDING_A_GAME.md).
    if (typeof m.mount !== "function") throw new Error(`${where}: mounted games need mount()`);
    return m;
  }
  if (!m.messages || typeof m.messages !== "object") throw new Error(`${where}: messages {type: maxBytes} required`);
  if (m.type === "authoritative") {
    for (const fn of ["create", "join", "message"]) {
      if (typeof m[fn] !== "function") throw new Error(`${where}: authoritative games need ${fn}()`);
    }
  }
  return m;
}

function load() {
  const games = new Map();
  const dirs = [path.join(__dirname, "..", "games")];
  if (cfg.EXTRA_GAMES_DIR) dirs.push(path.resolve(cfg.EXTRA_GAMES_DIR));
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js")).sort()) {
      const m = check(require(path.join(dir, f)), f);
      if (cfg.GAMES.length && !cfg.GAMES.includes(m.id)) continue;
      if (games.has(m.id)) throw new Error(`two game modules use the id ${m.id}`);
      games.set(m.id, m);
    }
  }
  return games;
}

module.exports = { load };
