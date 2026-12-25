// Integration tests:  npm test   (starts the server in-process on a free port with the test games from test/fixtures)
"use strict";
process.env.EXTRA_GAMES_DIR = require("path").join(__dirname, "fixtures");
process.env.HOST_GRACE_MS = "3000";
process.env.PLAYER_GRACE_MS = "3000";
process.env.ROOM_IDLE_MS = "4000";
process.env.SWEEP_MS = "500";
process.env.RATE_MSGS_PER_SEC = "20";
process.env.RATE_BURST = "40";
const http = require("http");
const WebSocket = require("ws");
const { start } = require("../src/server");

let fails = 0;
let passes = 0;
function ok(cond, what) {
  if (cond) passes++; else fails++;
  console.log((cond ? "PASS " : "FAIL ") + what);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let BASE = "";
function get(path, headers = {}) {
  return new Promise((resolve) => {
    http.get(BASE + path, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on("error", () => resolve({ code: 0, headers: {}, body: "" }));
  });
}

// WebSocket with a message queue and close info
function sock(path) {
  return new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + path);
    ws.msgs = [];
    ws.closeCode = 0;
    ws.on("message", (d) => { try { ws.msgs.push(JSON.parse(d.toString())); } catch (e) { ws.msgs.push(d.toString()); } });
    ws.on("close", (c) => { ws.closeCode = c || 1005; });
    ws.on("open", () => resolve(ws));
    ws.on("error", () => resolve(ws));
  });
}
async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(20);
  }
  return false;
}

// A fake game host: answers page requests and echoes player messages back with "echo:" (like a real host would answer)
async function host(game, code, key) {
  const h = await sock(`/v1/${game}/host?room=${code}${key ? "&key=" + key : ""}`);
  h.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === "http") {
      const body = m.path === "/big.bin" ? Buffer.alloc(7 * 1024 * 1024) : Buffer.from(`${game}:${m.path}:${JSON.stringify(m.q)}`);
      h.send(JSON.stringify({ t: "res", id: m.id, code: 200, type: "text/plain", b64: body.toString("base64") }));
    } else if (m.t === "msg") {
      h.send(JSON.stringify({ t: "send", cid: m.cid, d: JSON.stringify({ t: "echo", got: JSON.parse(m.d).t }) }));
    }
  });
  return h;
}

(async () => {
  const srv = start(0);
  await new Promise((r) => srv.server.once("listening", r));
  BASE = `http://127.0.0.1:${srv.server.address().port}`;

  // ---------- basics
  const dc = require("../games/doodle-clash");
  ok(dc.cacheable("/style.css") && !dc.cacheable("/tv.jpg") && !dc.cacheable("/img/a.png") && !dc.cacheable("/config.json"),
    "doodle-clash caches page files but never the live TV picture, drawings or config");
  ok((await get("/health")).body === "ok", "health check");
  const st = JSON.parse((await get("/v1/status")).body);
  ok(st.games.map((g) => g.id).join(",") === "doodle-clash,shino-othrek,test-counter,test-relay", "games registered: " + st.games.map((g) => g.id));

  // ---------- relay: host, join link, pages, isolation between games
  const h1 = await host("doodle-clash", "ABCD");
  ok(await until(() => h1.msgs.some((m) => m.t === "ok")), "doodle-clash host linked room ABCD");
  const key1 = h1.msgs.find((m) => m.t === "ok").key;
  const h2 = await host("test-relay", "ABCD");
  ok(await until(() => h2.msgs.some((m) => m.t === "ok")), "another game can use the same code ABCD (separate rooms)");
  const jl = await get("/v1/doodle-clash/r/ABCD");
  ok(jl.code === 302 && /op_room=doodle-clash\.ABCD/.test(jl.headers["set-cookie"]), "join link sets the game+room cookie");
  const p1 = await get("/style.css", { cookie: "op_room=doodle-clash.ABCD" });
  ok(p1.body.startsWith("doodle-clash:/style.css"), "page via cookie reaches the doodle-clash host");
  const p2 = await get("/style.css?g=test-relay&r=ABCD");
  ok(p2.body.startsWith("test-relay:/style.css"), "same path + code with g=test-relay reaches the other game's host");
  const legacy = await get("/style.css?r=ABCD");
  ok(legacy.body.startsWith("doodle-clash:"), "legacy ?r= links still reach Doodle Clash");
  const big = await get("/big.bin?g=test-relay&r=ABCD");
  ok(big.code === 502, "oversized page response refused (" + big.code + ")");
  ok((await get("/x?g=doodle-clash&r=ZZZZ")).code === 404, "unknown room -> 404 page");
  ok((await get("/v1/nogame/r/ABCD")).code === 404, "unknown game -> 404 page");

  // ---------- takeover protection
  const thief = await sock("/v1/doodle-clash/host?room=ABCD");
  ok(await until(() => thief.closeCode === 4009), "a second host cannot take room ABCD (4009)");

  // ---------- players: validation + anti-flood
  const c1 = await sock("/v1/doodle-clash/ws?r=ABCD");
  c1.send(JSON.stringify({ t: "hello", room: "ABCD", name: "سارة" }));
  ok(await until(() => c1.msgs.some((m) => m.t === "echo" && m.got === "hello")), "player message reaches the host and back");
  const c2 = await sock("/v1/doodle-clash/ws?r=ABCD");
  c2.send(JSON.stringify({ t: "give_points", n: 999 }));
  ok(await until(() => c2.closeCode === 4008), "unknown message type -> player disconnected (4008)");
  const c3 = await sock("/v1/doodle-clash/ws?r=ABCD");
  c3.send(JSON.stringify({ t: "profile", name: "x".repeat(5000) }));
  ok(await until(() => c3.closeCode === 4008), "oversized message -> disconnected");
  const c4 = await sock("/v1/doodle-clash/ws?r=ABCD");
  for (let i = 0; i < 200; i++) c4.send(JSON.stringify({ t: "ping" }));
  ok(await until(() => c4.closeCode === 4008), "flooding (200 msgs at once) -> disconnected");
  const c5 = await sock("/v1/test-relay/ws?r=ABCD");
  c5.send(JSON.stringify({ t: "submit" }));
  ok(await until(() => c5.closeCode === 4008), "each game has its own allowed types (submit not allowed in test-relay)");
  const wrong = await sock("/v1/doodle-clash/play?room=ABCD");
  ok(await until(() => wrong.readyState === 3), "relay game refuses the authoritative endpoint");

  // ---------- host reconnect: players are told to reconnect, same key reclaims the room
  h1.close();
  ok(await until(() => c1.closeCode === 4002), "host link lost -> players get 4002 (reconnect)");
  ok((await get("/style.css?g=doodle-clash&r=ABCD")).code === 503, "while the host is away pages say 'wait' (503)");
  const bad = await sock("/v1/doodle-clash/host?room=ABCD&key=wrong");
  ok(await until(() => bad.closeCode === 4009), "returning with the wrong key is refused");
  const h1b = await host("doodle-clash", "ABCD", key1);
  ok(await until(() => h1b.msgs.some((m) => m.t === "ok")), "host returns with its key and gets the room back");
  const c6 = await sock("/v1/doodle-clash/ws?r=ABCD");
  c6.send(JSON.stringify({ t: "hello", room: "ABCD", token: "t1" }));
  ok(await until(() => c6.msgs.some((m) => m.t === "echo")), "players reach the returned host");

  // ---------- authoritative game: server-side rules, seat tokens
  const a1 = await sock("/v1/test-counter/play?create=1");
  a1.send(JSON.stringify({ t: "hello", name: "علي" }));
  ok(await until(() => a1.msgs.some((m) => m.t === "welcome")), "authoritative: create a room and get a seat");
  const w1 = a1.msgs.find((m) => m.t === "welcome");
  const a2 = await sock(`/v1/test-counter/play?room=${w1.room}`);
  a2.send(JSON.stringify({ t: "hello", name: "منى" }));
  ok(await until(() => a2.msgs.some((m) => m.t === "welcome")), "second player joins by code " + w1.room);
  a2.send(JSON.stringify({ t: "add", n: 3 }));                 // not a2's turn -> dropped by the server
  a1.send(JSON.stringify({ t: "add", n: 9 }));                 // illegal amount -> dropped
  a1.send(JSON.stringify({ t: "add", n: 2 }));                 // legal
  ok(await until(() => a2.msgs.some((m) => m.t === "state" && m.total === 2)), "server applies only legal moves (total 2)");
  ok(!a2.msgs.some((m) => m.t === "state" && m.total > 2), "illegal / out-of-turn moves never counted");
  a2.close();
  await sleep(200);
  const a2b = await sock(`/v1/test-counter/play?room=${w1.room}`);
  a2b.send(JSON.stringify({ t: "hello", token: a2.msgs.find((m) => m.t === "welcome").token }));
  ok(await until(() => a2b.msgs.some((m) => m.t === "welcome" && m.resumed === true)), "player reconnects with the seat token (resumed)");
  const st2 = JSON.parse((await get("/v1/status")).body);
  ok(!JSON.stringify(st2).includes(w1.room), "status page never shows room codes");

  // ---------- mounted game (Shino Othrek): its own pages, rooms and protocol under /v1/shino-othrek/
  const sp = await get("/v1/shino-othrek/j/BKMX");
  ok(sp.code === 200 && sp.body.includes('content="/v1/shino-othrek"') && sp.body.includes('src="/v1/shino-othrek/app.js"') && !sp.body.includes("__BASE__"),
    "shino-othrek: join link serves the guest page with its base path");
  ok((await get("/v1/shino-othrek/app.js")).code === 200 && (await get("/v1/shino-othrek/style.css")).code === 200, "shino-othrek: page script + style");
  const cardsJson = await get("/v1/shino-othrek/content/cards.json");
  ok(cardsJson.code === 200 && JSON.parse(cardsJson.body).cards.length >= 30, "shino-othrek: deck has 30+ cards");
  const pic = await get("/v1/shino-othrek/content/art/c01.png");
  ok(pic.code === 200 && pic.headers["content-type"] === "image/png", "shino-othrek: card picture");
  ok((await get("/v1/shino-othrek/fonts/Cairo.ttf")).code === 200 && (await get("/v1/shino-othrek/content/ui/bg.png")).code === 200, "shino-othrek: font + background");
  ok((await get("/v1/shino-othrek/content/../src/room.js")).code !== 200 && (await get("/v1/shino-othrek/src/room.js")).code === 404, "shino-othrek: server code is never served");
  const sh = await sock("/v1/shino-othrek/ws");
  sh.send(JSON.stringify({ t: "create_room", name: "عثمان" }));
  ok(await until(() => sh.msgs.some((m) => m.t === "welcome")), "shino-othrek: host creates a room");
  const sw = sh.msgs.find((m) => m.t === "welcome");
  ok(/^http:\/\/127\.0\.0\.1:\d+\/v1\/shino-othrek\/j\/[A-Z]{4}$/.test(sw.join_url), "shino-othrek: QR link points at this server: " + sw.join_url);
  const sg = [];
  for (const name of ["سارة", "غانم"]) {
    const g = await sock("/v1/shino-othrek/ws");
    g.send(JSON.stringify({ t: "join", room: sw.room, name }));
    sg.push(g);
  }
  ok(await until(() => sg.every((g) => g.msgs.some((m) => m.t === "welcome"))), "shino-othrek: two guests join by code");
  sh.send(JSON.stringify({ t: "start", rounds: 5 }));
  ok(await until(() => sh.msgs.some((m) => m.t === "state" && m.phase === "write")), "shino-othrek: match starts (write phase)");
  const info = JSON.parse((await get("/v1/shino-othrek/api/room/" + sw.room)).body);
  ok(info.exists === true, "shino-othrek: room info");
  const st3 = JSON.parse((await get("/v1/status")).body).games.find((g) => g.id === "shino-othrek");
  ok(st3 && st3.rooms === 1 && st3.players === 3 && !JSON.stringify(st3).includes(sw.room), "shino-othrek: status counts (no codes)");
  const wrongKind = await sock("/v1/shino-othrek/play?create=1");
  ok(await until(() => wrongKind.readyState === 3), "shino-othrek refuses the other games' endpoints");
  const relayIso = await sock("/v1/doodle-clash/ws?r=" + sw.room);
  ok(await until(() => relayIso.readyState === 3), "a shino-othrek code is not a doodle-clash room");
  for (const w of [sh, ...sg]) w.close();

  // ---------- cleanup: idle rooms close by themselves
  const h3 = await host("test-relay", "IDLE");
  await until(() => h3.msgs.some((m) => m.t === "ok"));
  ok(await until(() => h3.closeCode === 4001, 8000), "idle room closed automatically");
  h2.close();
  ok(await until(() => srv.rooms.get("test-relay", "ABCD") === null, 6000), "abandoned room removed after the host grace time");
  const h4 = await host("test-relay", "BYEZ");
  await until(() => h4.msgs.some((m) => m.t === "ok"));
  h4.send(JSON.stringify({ t: "close" }));
  ok(await until(() => srv.rooms.get("test-relay", "BYEZ") === null, 1500), "host closing the room ends it at once");

  for (const w of [h1b, c6, a1, a2b]) w.close();
  await srv.stop();
  console.log(`== server tests: ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})();
