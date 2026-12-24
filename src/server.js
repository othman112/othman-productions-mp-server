// Othman Productions Multiplayer Server - one shared backend for all Othman Productions multiplayer games.
// HTTP + WebSocket on ONE port (what Render web services allow; no UDP). See docs/PROTOCOL.md.
//
// Routes (v1; <game> = game id, <CODE> = room code):
//   GET  /health                        "ok"   (Render health check)
//   GET  /v1/status                     games, room / player counts (no room codes)
//   GET  /v1/<game>/r/<CODE>            join link (QR): remembers game+room in a cookie, opens the room's page
//   GET  /<anything>?g=<game>&r=<CODE>  (or with that cookie) relay games: page files from the room's host
//   WS   /v1/<game>/host?room=CODE[&key=K]   relay games: the game's host links its room
//   WS   /v1/<game>/ws?r=CODE                relay games: a player's game socket
//   WS   /v1/<game>/play?room=CODE | ?create=1   authoritative games: a player
//   GET  /v1/<game>/...   WS /v1/<game>/ws     mounted games: the game's own pages, rooms and protocol
//   legacy (first Doodle Clash relay):  /r/<CODE>  /host?room=  /ws?r=   ->  game "doodle-clash"
"use strict";
const http = require("http");
const { WebSocketServer } = require("ws");
const cfg = require("./config");
const registry = require("./registry");
const { RoomManager } = require("./rooms");
const { CODE_RE, GAME_RE, cookies, page } = require("./util");

const LEGACY_GAME = "doodle-clash";
const COOKIE = "op_room";

function start(port = cfg.PORT) {
  const games = registry.load();
  const rooms = new RoomManager(games);
  // mounted games bring their own rooms + pages; they live under /v1/<id>/
  const mounts = new Map();
  for (const g of games.values()) {
    if (g.type === "mounted") mounts.set(g.id, g.mount({ base: `/v1/${g.id}`, log: (line) => console.log(`[${g.id}] ${line}`) }));
  }

  // game+room of a page request: ?g=&r= first, else the cookie set by the join link
  function target(req, url) {
    let g = String(url.searchParams.get("g") || "");
    let r = String(url.searchParams.get("r") || "").toUpperCase();
    if (!GAME_RE.test(g) || !CODE_RE.test(r)) {
      const c = decodeURIComponent(cookies(req)[COOKIE] || "");
      const i = c.indexOf(".");
      if (i > 0 && CODE_RE.test(c.slice(i + 1))) {
        g = c.slice(0, i);
        r = c.slice(i + 1);
      } else if (CODE_RE.test(r)) {
        g = LEGACY_GAME;              // legacy links (first Doodle Clash relay) carried only r=
      }
    }
    return GAME_RE.test(g) && CODE_RE.test(r) ? { g, r } : null;
  }

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://x");
    } catch (e) {
      return page(res, 400, "رابط غير صحيح", "");
    }
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch (e) {
      return page(res, 400, "رابط غير صحيح", "");
    }
    if (req.method !== "GET" && req.method !== "HEAD") return page(res, 405, "غير مسموح", "");
    if (path.includes("..") || path.includes("\\")) return page(res, 400, "رابط غير صحيح", "");
    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      return res.end("ok");
    }
    if (path === "/v1/status") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      const s = rooms.stats();
      for (const g of s.games) if (mounts.has(g.id)) Object.assign(g, mounts.get(g.id).stats());
      return res.end(JSON.stringify({ server: "Othman Productions Multiplayer Server", version: cfg.VERSION, ...s }));
    }
    const mm = /^\/v1\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
    if (mm && mounts.has(mm[1])) return mounts.get(mm[1]).handleRequest(req, res, mm[2] || "/");
    // join link
    let m = /^\/v1\/([a-z0-9-]+)\/r\/([A-Za-z]{4,6})\/?$/.exec(path) || (/^\/r\/([A-Za-z]{4,6})\/?$/.exec(path) && [null, LEGACY_GAME, path.split("/")[2]]);
    if (m) {
      const game = games.get(m[1]);
      const code = String(m[2]).toUpperCase();
      if (!game) return page(res, 404, "لعبة غير معروفة", "هذا الرابط لا يخص أي لعبة على السيرفر.");
      if (game.type !== "relay") return page(res, 200, game.name || game.id, `افتح اللعبة واكتب رمز الغرفة: ${code}`);
      res.writeHead(302, {
        "Set-Cookie": `${COOKIE}=${game.id}.${code}; Path=/; Max-Age=43200; SameSite=Lax; Secure; HttpOnly`,
        Location: `/?g=${game.id}&r=${code}`, "Cache-Control": "no-store",
      });
      return res.end();
    }
    const t = target(req, url);
    if (!t) return page(res, 404, "Othman Productions", "امسح رمز QR من جهاز صاحب الغرفة للدخول.");
    const game = games.get(t.g);
    const room = game && game.type === "relay" ? rooms.get(t.g, t.r) : null;
    if (!room) return page(res, 404, "الغرفة مغلقة", `لا توجد غرفة مفتوحة بالرمز ${t.r}. اطلب من صاحب الغرفة أن يفتحها من جديد.`);
    const q = {};
    url.searchParams.forEach((v, k) => { if (k !== "g") q[k] = v; });
    room.http(req, res, path === "/" ? "/index.html" : path, q);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: cfg.MAX_WS_MESSAGE, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://x");
    } catch (e) {
      return socket.destroy();
    }
    let gameId = "";
    let kind = "";
    const m = /^\/v1\/([a-z0-9-]+)\/(host|ws|play)$/.exec(url.pathname);
    if (m) {
      gameId = m[1];
      kind = m[2];
    } else if (url.pathname === "/host" || url.pathname === "/ws") {
      gameId = LEGACY_GAME;
      kind = url.pathname.slice(1);
    }
    const game = games.get(gameId);
    if (game && game.type === "mounted") {
      if (kind !== "ws") return socket.destroy();
      return wss.handleUpgrade(req, socket, head, (ws) => {
        ws.alive = true;
        ws.on("pong", () => { ws.alive = true; });
        ws.on("error", () => {});
        mounts.get(game.id).handleConnection(ws, req);
      });
    }
    if (!game || (kind === "play") !== (game.type === "authoritative")) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on("pong", () => { ws.alive = true; });
      ws.on("error", () => {});
      if (kind === "host") {
        const code = String(url.searchParams.get("room") || "").toUpperCase();
        let room = rooms.get(game.id, code);
        if (!room) {
          const made = rooms.create(game, code);
          if (made.error) return ws.close(made.error === "room taken" ? 4009 : 4013, made.error);
          room = made.room;
        }
        room.attachHost(ws, String(url.searchParams.get("key") || ""));
      } else if (kind === "ws") {
        const code = String(url.searchParams.get("r") || "").toUpperCase();
        const room = rooms.get(game.id, code);
        if (!room) return ws.close(4004, "no room");
        room.addClient(ws);
      } else {
        let room = null;
        if (url.searchParams.get("create") === "1") {
          const made = rooms.create(game, "");
          if (made.error) return ws.close(4013, made.error);
          room = made.room;
        } else {
          room = rooms.get(game.id, url.searchParams.get("room"));
        }
        if (!room) {
          ws.send(JSON.stringify({ t: "error", code: "no_room", text: "room not found" }));
          return ws.close(4004, "no room");
        }
        room.addClient(ws);
      }
    });
  });

  // connections that died without saying so (phone lost signal) are dropped
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      try { ws.ping(); } catch (e) {}
    }
  }, cfg.HEARTBEAT_MS);
  beat.unref();

  server.listen(port, () => {
    const a = server.address();
    console.log(`Othman Productions Multiplayer Server ${cfg.VERSION} on :${a.port} - games: ${[...games.keys()].join(", ")}`);
  });
  const stop = () => new Promise((resolve) => {
    clearInterval(beat);
    rooms.stop();
    for (const mt of mounts.values()) mt.close();
    for (const ws of wss.clients) ws.terminate();
    server.close(() => resolve());
  });
  return { server, rooms, games, stop };
}

if (require.main === module) {
  const s = start();
  const bye = () => s.stop().then(() => process.exit(0));
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}

module.exports = { start };
