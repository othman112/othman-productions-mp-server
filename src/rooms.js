// Room manager: every room belongs to exactly one game (key "<gameId>:<CODE>"), so two games can use the same code
// without ever meeting. Creates rooms with unique codes, closes idle / abandoned ones, keeps the page cache small.
"use strict";
const cfg = require("./config");
const { CODE_RE, newCode } = require("./util");
const { RelayRoom } = require("./relay_room");
const { AuthRoom } = require("./auth_room");

class RoomManager {
  constructor(games) {
    this.games = games;               // Map id -> module
    this.rooms = new Map();
    this.cacheBytes = 0;
    this.sweeper = setInterval(() => this.sweep(), cfg.SWEEP_MS);
    this.sweeper.unref();
  }

  key(gameId, code) { return `${gameId}:${code}`; }

  get(gameId, code) {
    return this.rooms.get(this.key(gameId, String(code || "").toUpperCase())) || null;
  }

  // code "" = pick a free one. Returns {room} or {error}.
  create(game, code) {
    if (this.rooms.size >= cfg.MAX_ROOMS_TOTAL) return { error: "server full" };
    if (code) {
      code = String(code).toUpperCase();
      if (!CODE_RE.test(code)) return { error: "bad room code" };
      if (this.rooms.has(this.key(game.id, code))) return { error: "room taken" };
    } else {
      for (let i = 0; i < 50 && (!code || this.rooms.has(this.key(game.id, code))); i++) code = newCode(game.codeLength || 4);
      if (this.rooms.has(this.key(game.id, code))) return { error: "no free code" };
    }
    const room = game.type === "relay" ? new RelayRoom(this, game, code) : new AuthRoom(this, game, code);
    this.rooms.set(this.key(game.id, code), room);
    return { room };
  }

  closeRoom(room, reason) {
    if (this.rooms.get(this.key(room.game.id, room.code)) === room) this.rooms.delete(this.key(room.game.id, room.code));
    room.close(reason);
  }

  cacheGrew(bytes) {
    this.cacheBytes += bytes;
    if (this.cacheBytes > cfg.TOTAL_CACHE_BYTES) {
      // drop the caches of the rooms that were quiet the longest until we are back under the limit
      const byAge = [...this.rooms.values()].filter((r) => r.cacheBytes > 0).sort((a, b) => a.lastActive - b.lastActive);
      for (const r of byAge) {
        if (this.cacheBytes <= cfg.TOTAL_CACHE_BYTES * 0.75) break;
        r.clearCache();
      }
    }
  }

  sweep() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const why = room.expired(now);
      if (why) this.closeRoom(room, why);
    }
  }

  stats() {
    const games = [];
    for (const g of this.games.values()) {
      const rooms = [...this.rooms.values()].filter((r) => r.game === g);
      games.push({ id: g.id, name: g.name || g.id, type: g.type, rooms: rooms.length,
        players: rooms.reduce((n, r) => n + r.playerCount(), 0) });
    }
    return { rooms: this.rooms.size, cacheKB: Math.round(this.cacheBytes / 1024), games };
  }

  stop() {
    clearInterval(this.sweeper);
    for (const r of [...this.rooms.values()]) this.closeRoom(r, "server stopping");
  }
}

module.exports = { RoomManager };
