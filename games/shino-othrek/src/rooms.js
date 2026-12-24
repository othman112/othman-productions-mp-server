'use strict';
// Room registry + message dispatch. Still pure: no sockets, no timers, time comes from `now()`.
// The transport (server.js) calls connect / handle / disconnect / tick.

const crypto = require('node:crypto');
const { Room } = require('./room');
const { normalizeCode, randomCode } = require('./text');
const { errorMsg } = require('./messages');

const DEFAULTS = {
  writeMs: 45000,
  voteMs: 25000,
  capacity: 12,
  minPlayers: 3,
  defaultRounds: 5,
  idleRoomMs: 30 * 60 * 1000, // delete rooms with nobody connected for this long
  lobbyGhostMs: 2 * 60 * 1000, // drop lobby seats (non-host) disconnected for this long
  disconnectGraceMs: 8000, // a dropped player still blocks the early end of write/vote this long (refresh, blip)
  maxRooms: 2000,
};

class RoomManager {
  /**
   * @param {object} o
   * @param {Array} o.cards
   * @param {object} [o.config]  overrides of DEFAULTS
   * @param {string} [o.publicUrl] base for join_url
   * @param {function} [o.now]   monotonic ms clock
   * @param {function} [o.log]
   * @param {function} [o.randInt]
   */
  constructor({ cards, config = {}, publicUrl = '', now, log, randInt } = {}) {
    if (!Array.isArray(cards) || cards.length === 0) throw new Error('RoomManager needs a non-empty deck');
    this.cards = cards;
    this.cfg = { ...DEFAULTS, ...config };
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
    this.now = now || (() => performance.now());
    this.log = log || (() => {});
    this.randInt = randInt || ((n) => crypto.randomInt(n));
    this.rooms = new Map();
  }

  joinUrl(code) {
    return `${this.publicUrl}/j/${code}`;
  }

  connect(conn) {
    conn.ctx = { room: null, player: null };
  }

  /** Handle one parsed message object from a connection. */
  handle(conn, msg) {
    const now = this.now();
    if (!conn.ctx) this.connect(conn);
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
      conn.send(errorMsg('bad_message'));
      return;
    }
    if (msg.t === 'ping') {
      conn.send({ t: 'pong' });
      return;
    }
    // Let deadlines that already passed take effect before judging this message.
    this.tick();

    switch (msg.t) {
      case 'create_room': return this._create(conn, msg, now);
      case 'join': return this._join(conn, msg, now);
      case 'resume': return this._resume(conn, msg, now);
      case 'leave': return this._leave(conn, now);
      case 'start':
      case 'submit':
      case 'vote':
      case 'next':
      case 'rematch':
        return this._seatCommand(conn, msg, now);
      default:
        conn.send(errorMsg('bad_message'));
    }
  }

  disconnect(conn) {
    const { room, player } = conn.ctx || {};
    if (!room || !player) return;
    room.disconnect(player, this.now());
    room.broadcast(this.now());
  }

  /** Advance every room's timers and clean up idle rooms. */
  tick() {
    const now = this.now();
    for (const [code, room] of this.rooms) {
      if (room.tick(now)) room.broadcast(now);
      if (room.emptySince !== null && now - room.emptySince >= this.cfg.idleRoomMs) {
        this.rooms.delete(code);
        this.log(`room ${code} deleted (idle)`);
      }
    }
  }

  roomInfo(rawCode) {
    const code = normalizeCode(rawCode);
    const room = code && this.rooms.get(code);
    if (!room) return { exists: false };
    return room.summary();
  }

  stats() {
    return { rooms: this.rooms.size };
  }

  // ---------- handlers ----------

  _leaveCurrent(conn, now) {
    const { room, player } = conn.ctx;
    if (!room || !player) return;
    room.disconnect(player, now);
    room.broadcast(now);
  }

  _welcome(conn, room, player, now) {
    conn.send({ t: 'welcome', room: room.code, player_id: player.id, token: player.token, is_host: player.isHost, join_url: room.joinUrl });
    room.broadcast(now);
  }

  _create(conn, msg, now) {
    if (this.rooms.size >= this.cfg.maxRooms) return conn.send(errorMsg('bad_message'));
    this._leaveCurrent(conn, now);
    let code;
    for (let i = 0; i < 1000; i++) {
      const c = randomCode(this.randInt);
      if (!this.rooms.has(c)) { code = c; break; }
    }
    if (!code) return conn.send(errorMsg('bad_message'));
    const room = new Room({
      code, cards: this.cards, config: this.cfg, joinUrl: this.joinUrl(code), now, log: this.log, randInt: this.randInt,
    });
    const r = room.addHost(conn, msg.name, now);
    if (r.error) return conn.send(errorMsg(r.error));
    this.rooms.set(code, room);
    this._welcome(conn, room, r.player, now);
  }

  _join(conn, msg, now) {
    const code = normalizeCode(msg.room);
    const room = code && this.rooms.get(code);
    if (!room) return conn.send(errorMsg('room_not_found'));
    if (conn.ctx.room === room && conn.ctx.player) return conn.send(errorMsg('wrong_phase'));
    this._leaveCurrent(conn, now);
    const r = room.join(conn, msg.name, now);
    if (r.error) return conn.send(errorMsg(r.error));
    this._welcome(conn, room, r.player, now);
  }

  _resume(conn, msg, now) {
    const code = normalizeCode(msg.room);
    const room = code && this.rooms.get(code);
    if (!room) return conn.send(errorMsg('room_not_found'));
    const p = room.playerByToken(msg.token);
    if (!p) return conn.send(errorMsg('bad_token'));
    if (conn.ctx.player !== p) this._leaveCurrent(conn, now);
    const r = room.resume(conn, msg.token, now);
    if (r.error) return conn.send(errorMsg(r.error));
    this._welcome(conn, room, r.player, now);
  }

  _leave(conn, now) {
    const { room, player } = conn.ctx;
    if (!room || !player) return;
    const r = room.leave(player, now);
    if (r.closeRoom) {
      this._closeRoom(room, now);
      return;
    }
    room.broadcast(now);
  }

  _closeRoom(room, now) {
    for (const p of room.players) {
      if (!p.conn) continue;
      const c = p.conn;
      room._detach(p, now);
      c.send(errorMsg('room_closed'));
    }
    room.closed = true;
    this.rooms.delete(room.code);
    this.log(`room ${room.code} closed`);
  }

  _seatCommand(conn, msg, now) {
    const { room, player } = conn.ctx;
    if (!room || !player) return conn.send(errorMsg(msg.t === 'start' || msg.t === 'next' || msg.t === 'rematch' ? 'not_host' : 'not_in_match'));
    let r;
    switch (msg.t) {
      case 'start': r = room.start(player, msg.rounds, now); break;
      case 'submit': r = room.submit(player, msg, now); break;
      case 'vote': r = room.vote(player, msg, now); break;
      case 'next': r = room.next(player, msg, now); break;
      case 'rematch': r = room.rematch(player, msg, now); break;
    }
    if (r.error) return conn.send(errorMsg(r.error));
    if (r.ack) conn.send(r.ack);
    room.broadcast(now);
  }
}

module.exports = { RoomManager, DEFAULTS };
