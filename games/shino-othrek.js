// شنو عذرك؟ (Shino Othrek?) - Kuwaiti excuse party game. A "mounted" game: its own room server + guest web page run
// here under /v1/shino-othrek/ (rooms, rules, timers, reconnect tokens: see games/shino-othrek/src/).
//   guest page + QR join link   https://<server>/v1/shino-othrek/j/<CODE>
//   WebSocket (host app + guests) wss://<server>/v1/shino-othrek/ws
// The files in games/shino-othrek/ are a COPY: the master is the game project (Shino Othrek\GAME FILES\server +
// app\content + app\assets\fonts). Update them with Shino Othrek\GAME FILES\tools\sync_to_op_server.ps1, never by hand.
"use strict";
const path = require("path");

const dir = path.join(__dirname, "shino-othrek");

module.exports = {
  id: "shino-othrek",
  name: "شنو عذرك؟",
  type: "mounted",
  maxPlayers: 12,
  mount({ base, log }) {
    const { createMount } = require(path.join(dir, "src", "mount.js"));
    const ext = String(process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || "").replace(/\/+$/, "");
    return createMount({
      base,
      log,
      contentDir: path.join(dir, "content"),
      fontsDir: path.join(dir, "fonts"),
      publicDir: path.join(dir, "public"),
      publicUrl: ext ? ext + base : "",     // empty: taken from the first request's Host header
      heartbeatMs: 0,                       // the shared server already pings every socket
      config: { maxRooms: Number(process.env.SHINO_MAX_ROOMS || 40) },
    });
  },
};
