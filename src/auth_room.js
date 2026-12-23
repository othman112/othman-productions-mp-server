// Authoritative room: the game's logic runs HERE (a module in games/), players are thin clients. For future games
// that want server-side rules / anti-cheat (the server decides, clients only ask).
//
// players (wss /v1/<game>/play?room=CODE  or  ?create=1 to open a new room)
//   first frame from the client: {t:"hello", name, token?}   token = the seat token of an earlier connection
//   server -> client: {t:"welcome", pid, token, room, game, resumed}  then whatever the module sends
//                     {t:"error", code, text} before closing
//   client -> server: any of the module's message types (validated: type whitelist, size, rate, module.validate)
// A dropped player keeps the seat PLAYER_GRACE_MS (reconnect with the token), then module.leave() is called.
"use strict";
const cfg = require("./config");
const { newKey, RateLimiter, parseJson } = require("./util");

class AuthRoom {
  constructor(manager, game, code) {
    this.manager = manager;
    this.game = game;
    this.code = code;
    this.players = new Map();          // pid -> {pid, name, token, ws, lostAt, rate}
    this.nextPid = 1;
    this.lastActive = Date.now();
    this.closed = false;
    this.api = this.makeApi();
    this.state = game.create(this.api) || {};
    this.timer = null;
    if (game.tickMs > 0 && typeof game.tick === "function") {
      let last = Date.now();
      this.timer = setInterval(() => {
        const now = Date.now();
        this.safe(() => game.tick(this.api, (now - last) / 1000));
        last = now;
      }, Math.max(50, game.tickMs));
    }
  }

  get kind() { return "authoritative"; }
  playerCount() { return [...this.players.values()].filter((p) => p.ws).length; }
  touch() { this.lastActive = Date.now(); }

  // What modules get: they never touch sockets directly.
  makeApi() {
    const room = this;
    return {
      get code() { return room.code; },
      get state() { return room.state; },
      set state(v) { room.state = v; },
      players: () => [...room.players.values()].map((p) => ({ pid: p.pid, name: p.name, connected: !!p.ws })),
      send: (pid, msg) => room.sendTo(pid, msg),
      broadcast: (msg, exceptPid) => { for (const p of room.players.values()) if (p.pid !== exceptPid) room.sendTo(p.pid, msg); },
      kick: (pid, text) => room.kick(pid, text),
      close: (reason) => room.manager.closeRoom(room, reason || "game over"),
    };
  }

  safe(fn) {
    try {
      return fn();
    } catch (e) {
      console.error(`[${this.game.id}:${this.code}] module error:`, e && e.stack ? e.stack : e);
      return undefined;
    }
  }

  sendTo(pid, msg) {
    const p = this.players.get(pid);
    if (p && p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }

  kick(pid, text) {
    const p = this.players.get(pid);
    if (!p) return;
    if (p.ws) {
      p.ws.send(JSON.stringify({ t: "error", code: "kicked", text: text || "" }));
      p.ws.close(4003, "kicked");
    }
    this.players.delete(pid);
    this.safe(() => this.game.leave && this.game.leave(this.api, { pid: p.pid, name: p.name }));
  }

  addClient(ws) {
    this.touch();
    const rate = new RateLimiter(cfg.RATE_MSGS_PER_SEC, cfg.RATE_BURST, cfg.RATE_BYTES_PER_MIN);
    let me = null;
    const fail = (code, text, closeCode) => {
      ws.send(JSON.stringify({ t: "error", code, text }));
      ws.close(closeCode || 4000, code);
    };
    ws.on("message", (data, isBinary) => {
      if (isBinary) return ws.close(4008, "text only");
      const text = data.toString();
      if (!rate.take(text.length)) return ws.close(4008, "too fast");
      const m = parseJson(text);
      if (!m || typeof m.t !== "string") return ws.close(4008, "bad message");
      this.touch();
      if (!me) {
        if (m.t !== "hello" || text.length > 4096) return fail("hello_first", "send hello first", 4008);
        me = this.hello(ws, m, fail);
        return;
      }
      if (m.t === "ping") return ws.send(JSON.stringify({ t: "pong" }));
      const max = this.game.messages[m.t];
      if (max === undefined) return ws.close(4008, "unknown type");
      if (text.length > max) return ws.close(4008, "too big");
      if (typeof this.game.validate === "function") {
        const ok = this.safe(() => this.game.validate(this.api, { pid: me.pid, name: me.name }, m));
        if (ok !== true && ok !== undefined) return;     // invalid moves are dropped, the player stays
      }
      this.safe(() => this.game.message(this.api, { pid: me.pid, name: me.name }, m));
    });
    ws.on("close", () => {
      if (me && me.ws === ws) {
        me.ws = null;
        me.lostAt = Date.now();
        this.safe(() => this.game.disconnect && this.game.disconnect(this.api, { pid: me.pid, name: me.name }));
      }
    });
  }

  hello(ws, m, fail) {
    const name = String(m.name || "").trim().slice(0, 24);
    if (m.token) {
      for (const p of this.players.values()) {
        if (p.token === String(m.token)) {
          if (p.ws && p.ws !== ws) p.ws.close(4010, "replaced");
          p.ws = ws;
          p.lostAt = 0;
          ws.send(JSON.stringify({ t: "welcome", pid: p.pid, token: p.token, room: this.code, game: this.game.id, resumed: true }));
          this.safe(() => this.game.reconnect && this.game.reconnect(this.api, { pid: p.pid, name: p.name }));
          return p;
        }
      }
    }
    if (!name) { fail("need_name", "name required"); return null; }
    if (this.players.size >= this.game.maxPlayers) { fail("full", "room full", 4013); return null; }
    const p = { pid: this.nextPid++, name, token: newKey(), ws, lostAt: 0 };
    const ok = this.safe(() => this.game.join(this.api, { pid: p.pid, name: p.name }, m));
    if (ok !== true && ok !== undefined) {
      fail("refused", typeof ok === "string" ? ok : "cannot join");
      return null;
    }
    this.players.set(p.pid, p);
    ws.send(JSON.stringify({ t: "welcome", pid: p.pid, token: p.token, room: this.code, game: this.game.id, resumed: false }));
    this.safe(() => this.game.joined && this.game.joined(this.api, { pid: p.pid, name: p.name }));
    return p;
  }

  expired(now) {
    for (const p of [...this.players.values()]) {
      if (!p.ws && p.lostAt && now - p.lostAt > cfg.PLAYER_GRACE_MS) {
        this.players.delete(p.pid);
        this.safe(() => this.game.leave && this.game.leave(this.api, { pid: p.pid, name: p.name }));
      }
    }
    if (this.players.size === 0 && now - this.lastActive > 60 * 1000) return "empty";
    if (now - this.lastActive > cfg.ROOM_IDLE_MS) return "idle";
    return "";
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const p of this.players.values()) if (p.ws) p.ws.close(4001, reason || "room closed");
    this.players.clear();
    this.safe(() => this.game.closed && this.game.closed(this.api));
  }
}

module.exports = { AuthRoom };
