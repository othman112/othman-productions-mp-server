// Relay room: the game's own host (a phone or laptop running the game) is the authority; the server passes the
// host's web pages and messages to players' browsers. Used by games whose logic lives in the Godot host (Doodle Clash).
// Server-side protection here: only the game's player message types, size limit per type, per-player rate limit,
// connection limit, host secret key (nobody can take over a room), page responses capped and cached.
//
// host link  (wss /v1/<game>/host?room=CODE[&key=K])
//   server -> host: {t:"ok",room,key,game}  {t:"open",cid}  {t:"msg",cid,d}  {t:"close",cid}  {t:"http",id,path,q}  {t:"pong"}
//   host -> server: {t:"send",cid,d}  {t:"kick",cid}  {t:"res",id,code,type,b64}  {t:"ping"}  {t:"close"} (end the room now)
// players    (wss /v1/<game>/ws?r=CODE)  plain text frames, exactly what the game's own WebSocket protocol uses.
"use strict";
const cfg = require("./config");
const { newKey, RateLimiter, parseJson, page } = require("./util");

class RelayRoom {
  constructor(manager, game, code) {
    this.manager = manager;
    this.game = game;
    this.code = code;
    this.key = newKey();
    this.host = null;
    this.hostLostAt = 0;
    this.clients = new Map();          // cid -> {ws, rate}
    this.nextCid = 1;
    this.pending = new Map();          // request id -> callback
    this.rid = 0;
    this.cache = new Map();            // path -> {code, type, body}
    this.cacheBytes = 0;
    this.lastActive = Date.now();
    this.closed = false;
  }

  get kind() { return "relay"; }
  playerCount() { return this.clients.size; }
  touch() { this.lastActive = Date.now(); }

  // ---------------------------------------------------------------- host
  attachHost(ws, key) {
    if (this.host && this.host.readyState === 1) return ws.close(4009, "room taken");
    if (this.hostLostAt && key !== this.key) return ws.close(4009, "room taken");   // only the same host may come back
    this.host = ws;
    this.hostLostAt = 0;
    this.touch();
    this.clearCache();                 // a returning host may run a newer game version
    this.toHost({ t: "ok", room: this.code, key: this.key, game: this.game.id });
    ws.on("message", (data, isBinary) => {
      if (isBinary || this.host !== ws) return;
      this.touch();
      const m = parseJson(data.toString());
      if (!m) return;
      if (m.t === "send") {
        const c = this.clients.get(m.cid);
        if (c && c.ws.readyState === 1) c.ws.send(String(m.d));
      } else if (m.t === "kick") {
        const c = this.clients.get(m.cid);
        if (c) c.ws.close(1000, "bye");
      } else if (m.t === "res") {
        const done = this.pending.get(m.id);
        if (done) {
          this.pending.delete(m.id);
          const body = Buffer.from(String(m.b64 || ""), "base64");
          done(body.length > cfg.MAX_HTTP_BODY
            ? { code: 502, type: "text/plain", body: Buffer.from("too big") }
            : { code: Number(m.code) || 200, type: String(m.type || "application/octet-stream"), body });
        }
      } else if (m.t === "ping") {
        this.toHost({ t: "pong" });
      } else if (m.t === "close") {
        this.manager.closeRoom(this, "closed by host");     // deliberate end: no grace time
      }
    });
    ws.on("close", () => {
      if (this.host !== ws) return;
      this.host = null;
      this.hostLostAt = Date.now();     // kept HOST_GRACE_MS for the host to reconnect with its key
      for (const c of this.clients.values()) c.ws.close(4002, "host away");   // players' clients reconnect by themselves
      this.clients.clear();
      this.failPending(503);
    });
  }

  toHost(m) {
    if (this.host && this.host.readyState === 1) this.host.send(JSON.stringify(m));
  }

  hostOnline() {
    return !!(this.host && this.host.readyState === 1);
  }

  // ---------------------------------------------------------------- players
  addClient(ws) {
    if (!this.hostOnline()) return ws.close(4002, "host away");
    if (this.clients.size >= this.game.maxPlayers + 4) return ws.close(4013, "room full");
    const cid = this.nextCid++;
    const c = { ws, rate: new RateLimiter(cfg.RATE_MSGS_PER_SEC, cfg.RATE_BURST, cfg.RATE_BYTES_PER_MIN) };
    this.clients.set(cid, c);
    this.touch();
    this.toHost({ t: "open", cid });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return ws.close(4008, "text only");
      const text = data.toString();
      const why = this.checkPlayerMessage(text, c);
      if (why) return ws.close(4008, why);
      this.touch();
      this.toHost({ t: "msg", cid, d: text });
    });
    ws.on("close", () => {
      if (this.clients.get(cid) === c) {
        this.clients.delete(cid);
        this.toHost({ t: "close", cid });
      }
    });
  }

  // "" = fine, else the reason the connection is closed (server-side validation, anti-flood)
  checkPlayerMessage(text, c) {
    if (!c.rate.take(text.length)) return "too fast";
    const m = parseJson(text);
    if (!m || typeof m.t !== "string") return "bad message";
    const max = this.game.messages[m.t];
    if (max === undefined) return "unknown type";
    if (text.length > max) return "too big";
    if (typeof this.game.validate === "function") {
      const r = this.game.validate(m);
      if (r !== true && r !== undefined) return typeof r === "string" ? r : "rejected";
    }
    return "";
  }

  // ---------------------------------------------------------------- pages (GET through the host)
  http(req, res, path, query) {
    if (!this.hostOnline()) {
      return page(res, 503, "لحظة...", "صاحب الغرفة يعيد الاتصال. حدّث الصفحة بعد قليل.");
    }
    this.touch();
    const head = req.method === "HEAD";
    const cacheable = this.game.cacheable ? this.game.cacheable(path) : false;
    if (cacheable && this.cache.has(path)) return send(res, this.cache.get(path), head);
    const id = ++this.rid;
    const timer = setTimeout(() => {
      if (this.pending.delete(id)) page(res, 504, "انتظر قليلًا", "جهاز صاحب الغرفة لم يرد. حاول مرة أخرى.");
    }, cfg.HTTP_WAIT_MS);
    this.pending.set(id, (r) => {
      clearTimeout(timer);
      if (r.code === 200 && cacheable && this.cacheBytes + r.body.length <= cfg.ROOM_CACHE_BYTES) {
        this.cache.set(path, r);
        this.cacheBytes += r.body.length;
        this.manager.cacheGrew(r.body.length);
      }
      send(res, r, head);
    });
    this.toHost({ t: "http", id, path, q: query });
  }

  clearCache() {
    this.manager.cacheGrew(-this.cacheBytes);
    this.cache.clear();
    this.cacheBytes = 0;
  }

  failPending(code) {
    for (const done of this.pending.values()) done({ code, type: "text/plain", body: Buffer.from("room unavailable") });
    this.pending.clear();
  }

  // ---------------------------------------------------------------- lifetime
  expired(now) {
    if (this.hostLostAt && now - this.hostLostAt > cfg.HOST_GRACE_MS) return "host gone";
    if (now - this.lastActive > cfg.ROOM_IDLE_MS) return "idle";
    return "";
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const c of this.clients.values()) c.ws.close(4001, "room closed");
    this.clients.clear();
    if (this.host) this.host.close(4001, reason || "room closed");
    this.host = null;
    this.failPending(503);
    this.clearCache();
  }
}

function send(res, r, head) {
  res.writeHead(r.code, { "Content-Type": r.type, "Content-Length": r.body.length, "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff" });
  res.end(head ? undefined : r.body);
}

module.exports = { RelayRoom };
