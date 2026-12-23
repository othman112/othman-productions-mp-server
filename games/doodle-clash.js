// Doodle Clash (معركة الشخابيط): relay game. The room and all game logic run in the Godot host (a phone or the laptop):
// it scores, times rounds and ignores late/invalid answers itself. This server only lets the game's own player messages
// through, with size limits per type and the shared rate limit (no other message type reaches the host).
"use strict";

module.exports = {
  id: "doodle-clash",
  name: "معركة الشخابيط",
  type: "relay",
  maxPlayers: 16,
  codeLength: 4,
  // player -> host message types (Doodle Clash web/app.js + net.js) and their largest allowed size in bytes
  messages: {
    hello: 4 * 1024,                 // {t, room, name, avatar} or {t, room, token}
    ping: 512,
    profile: 4 * 1024,               // name / avatar change in the lobby
    preview: 512 * 1024,             // small live thumbnail while drawing
    submit: 6 * 1024 * 1024,         // a drawing (base64 PNG) or text / vote answers
  },
  validate(m) {
    if (m.t === "hello" && m.name !== undefined && String(m.name).length > 40) return "name too long";
    if ((m.t === "submit" || m.t === "preview") && m.vid !== undefined && !Number.isFinite(Number(m.vid))) return "bad vid";
    return true;
  },
  // page files that are the same for everyone (cached on the server to save the host's upload); never the live
  // pictures: /img/ (drawings), /tv.jpg (the room's TV mirror for players without a TV)
  cacheable(path) {
    return path !== "/config.json" && !path.startsWith("/img/") && !path.startsWith("/gallery") && !path.startsWith("/tv");
  },
};
