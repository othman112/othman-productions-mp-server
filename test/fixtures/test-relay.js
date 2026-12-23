// TEST ONLY (loaded with EXTRA_GAMES_DIR=test/fixtures): a second relay game, to prove rooms of different games
// never meet even with the same room code.
"use strict";
module.exports = { id: "test-relay", name: "test relay", type: "relay", maxPlayers: 4, messages: { hello: 1024, move: 256 },
  cacheable: (p) => p === "/static.txt" };
