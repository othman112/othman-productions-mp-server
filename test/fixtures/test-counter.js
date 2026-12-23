// TEST ONLY: a tiny authoritative game (server-side rules): players add 1..3 to a shared counter, on their turn only.
// Shows the module API; the server decides, clients only ask.
"use strict";
module.exports = {
  id: "test-counter", name: "test counter", type: "authoritative", maxPlayers: 3,
  messages: { add: 128 },
  create: () => ({ total: 0, turn: 0, order: [] }),
  join(room, p) { room.state.order.push(p.pid); return true; },
  joined(room, p) { room.broadcast({ t: "state", total: room.state.total, players: room.players() }); },
  validate(room, p, m) {
    const n = Number(m.n);
    return Number.isInteger(n) && n >= 1 && n <= 3 && room.state.order[room.state.turn % room.state.order.length] === p.pid;
  },
  message(room, p, m) {
    room.state.total += Number(m.n);
    room.state.turn += 1;
    room.broadcast({ t: "state", total: room.state.total, by: p.pid });
  },
  leave(room, p) { room.state.order = room.state.order.filter((x) => x !== p.pid); },
};
