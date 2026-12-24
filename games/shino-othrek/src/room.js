'use strict';
// One room: seats, match flow, scoring. Pure game logic, no sockets and no timers.
// Time is always passed in as `now` (milliseconds, monotonic); deadlines advance in tick(now).
// A "conn" is any object with send(obj) and close(code, reason); the room only calls those.

const crypto = require('node:crypto');
const { cleanExcuse, cleanName, nameKey } = require('./text');

const ALLOWED_ROUNDS = [5, 10, 30];
const CLOSE_REPLACED = 4001; // older socket of a seat that resumed elsewhere

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function newExcuseId() {
  return 'e' + crypto.randomBytes(5).toString('hex');
}

function shuffle(arr, randInt) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const isInt = (v) => typeof v === 'number' && Number.isInteger(v);

class Room {
  /**
   * @param {object} o
   * @param {string} o.code
   * @param {Array} o.cards      deck entries {id,title,prompt,image,alt}
   * @param {object} o.config    {writeMs, voteMs, capacity, minPlayers, defaultRounds, lobbyGhostMs}
   * @param {string} o.joinUrl
   * @param {number} o.now
   * @param {function} [o.log]
   * @param {function} [o.randInt]
   */
  constructor({ code, cards, config, joinUrl, now, log, randInt }) {
    this.code = code;
    this.cards = cards;
    this.cfg = config;
    this.joinUrl = joinUrl;
    this.log = log || (() => {});
    this.randInt = randInt || ((n) => crypto.randomInt(n));

    this.players = []; // seats in join order
    this.hostId = null;
    this.nextNum = 1;

    this.phase = 'lobby';
    this.matchId = 0;
    this.roundNo = 0;
    this.roundsTotal = 0;
    this.deck = [];
    this.card = null;
    this.deadline = 0;
    this.phaseMs = 0;

    this.excuses = new Map(); // author id -> {id, text, authorId}
    this.order = []; // excuse ids, shuffled once per round
    this.votes = new Map(); // voter id -> excuse id
    this.scoredKey = null; // "match:round" once points were applied
    this.revealData = null;
    this.finalData = null;

    this.closed = false;
    this.emptySince = now; // time since nobody is connected (null while someone is)
  }

  // ---------- seats ----------

  player(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  playerByToken(token) {
    if (typeof token !== 'string' || token.length < 8 || token.length > 64) return null;
    return this.players.find((p) => p.token === token) || null;
  }

  get host() {
    return this.player(this.hostId);
  }

  connectedPlayers() {
    return this.players.filter((p) => p.conn);
  }

  matchPlayers() {
    return this.players.filter((p) => p.inMatch);
  }

  _newPlayer(name, isHost) {
    const p = {
      id: 'p' + this.nextNum++,
      name,
      key: nameKey(name),
      score: 0,
      token: newToken(),
      conn: null,
      isHost,
      inMatch: false,
      left: false,
      disconnectedAt: null,
    };
    this.players.push(p);
    if (isHost) this.hostId = p.id;
    return p;
  }

  _attach(p, conn, now) {
    if (p.conn && p.conn !== conn) {
      const old = p.conn;
      if (old.ctx) old.ctx.room = old.ctx.player = null;
      try { old.close(CLOSE_REPLACED, 'replaced'); } catch { /* already gone */ }
    }
    p.conn = conn;
    p.left = false;
    p.disconnectedAt = null;
    conn.ctx = conn.ctx || {};
    conn.ctx.room = this;
    conn.ctx.player = p;
    this.emptySince = null;
    void now;
  }

  _detach(p, now) {
    if (!p.conn) return;
    const c = p.conn;
    if (c.ctx) c.ctx.room = c.ctx.player = null;
    p.conn = null;
    p.disconnectedAt = now;
    if (this.connectedPlayers().length === 0) this.emptySince = now;
  }

  /** Create-time: the creator takes the first seat as host. */
  addHost(conn, rawName, now) {
    const name = cleanName(rawName);
    if (!name) return { error: 'name_invalid' };
    const p = this._newPlayer(name, true);
    this._attach(p, conn, now);
    this.log(`room ${this.code} created by ${p.id}`);
    return { player: p };
  }

  join(conn, rawName, now) {
    const name = cleanName(rawName);
    if (!name) return { error: 'name_invalid' };
    if (this.phase !== 'lobby') return { error: 'match_in_progress' };
    if (this.players.length >= this.cfg.capacity) return { error: 'room_full' };
    const key = nameKey(name);
    if (this.players.some((p) => p.key === key)) return { error: 'name_taken' };
    const p = this._newPlayer(name, false);
    this._attach(p, conn, now);
    this.log(`room ${this.code} join ${p.id} (${this.players.length}/${this.cfg.capacity})`);
    return { player: p };
  }

  resume(conn, token, now) {
    const p = this.playerByToken(token);
    if (!p) return { error: 'bad_token' };
    const replaced = !!(p.conn && p.conn !== conn);
    this._attach(p, conn, now);
    this.log(`room ${this.code} resume ${p.id}${p.isHost ? ' (host)' : ''}${replaced ? ' replacing old socket' : ''}`);
    this._checkEarlyEnd(now);
    return { player: p };
  }

  disconnect(p, now) {
    if (!p.conn) return;
    this._detach(p, now);
    this.log(`room ${this.code} disconnect ${p.id}${p.isHost ? ' (host)' : ''}`);
    this._checkEarlyEnd(now);
  }

  /** Returns {closeRoom:true} when the host leaves the lobby/final (the room ends). */
  leave(p, now) {
    if (p.isHost && (this.phase === 'lobby' || this.phase === 'final')) {
      this.log(`room ${this.code} host left, closing`);
      this._detach(p, now);
      return { closeRoom: true };
    }
    this._detach(p, now);
    if (this.phase === 'lobby') {
      this.players = this.players.filter((x) => x !== p);
      this.log(`room ${this.code} leave ${p.id} (seat freed)`);
    } else {
      p.left = true;
      this.log(`room ${this.code} leave ${p.id} (seat kept, marked left)`);
      this._checkEarlyEnd(now);
    }
    return {};
  }

  // ---------- host commands ----------

  start(p, rounds, now) {
    if (!p.isHost) return { error: 'not_host' };
    if (this.phase !== 'lobby') return { error: 'wrong_phase' };
    const connected = this.connectedPlayers();
    if (connected.length < this.cfg.minPlayers || !p.conn) return { error: 'not_enough_players' };
    let n = ALLOWED_ROUNDS.includes(rounds) ? rounds : this.cfg.defaultRounds;
    n = Math.max(1, Math.min(n, this.cards.length));

    this.matchId += 1;
    for (const x of this.players) {
      x.score = 0;
      x.inMatch = !!x.conn;
      x.left = false;
    }
    this.deck = shuffle(this.cards, this.randInt).slice(0, n);
    this.roundsTotal = n;
    this.finalData = null;
    this.log(`room ${this.code} match ${this.matchId} start: ${this.matchPlayers().length} players, ${n} rounds`);
    this._startRound(1, now);
    return {};
  }

  next(p, msg, now) {
    if (!p.isHost) return { error: 'not_host' };
    if (!isInt(msg.match_id) || !isInt(msg.round_no)) return { error: 'bad_message' };
    if (msg.match_id !== this.matchId || msg.round_no !== this.roundNo) return { error: 'stale' };
    if (this.phase !== 'reveal') return { error: 'wrong_phase' };
    if (this.roundNo < this.roundsTotal) this._startRound(this.roundNo + 1, now);
    else this._final();
    return {};
  }

  rematch(p, msg, now) {
    if (!p.isHost) return { error: 'not_host' };
    if (!isInt(msg.match_id)) return { error: 'bad_message' };
    if (msg.match_id !== this.matchId) return { error: 'stale' };
    if (this.phase !== 'final') return { error: 'wrong_phase' };
    // Players who explicitly left free their seats; disconnected ones keep them (they may resume).
    this.players = this.players.filter((x) => !x.left || x.isHost);
    for (const x of this.players) x.inMatch = false;
    this._resetRound();
    this.phase = 'lobby';
    this.roundNo = 0;
    this.roundsTotal = 0;
    this.card = null;
    this.deck = [];
    this.log(`room ${this.code} rematch -> lobby (${this.players.length} seats)`);
    void now;
    return {};
  }

  // ---------- player commands ----------

  submit(p, msg, now) {
    if (!isInt(msg.match_id) || !isInt(msg.round_no) || typeof msg.text !== 'string') return { error: 'bad_message' };
    if (!p.inMatch) return { error: 'not_in_match' };
    if (msg.match_id !== this.matchId || msg.round_no !== this.roundNo) return { error: 'stale' };
    if (this.phase !== 'write' || now >= this.deadline) return { error: 'wrong_phase' };
    if (this.excuses.has(p.id)) return { error: 'already_submitted' };
    const text = cleanExcuse(msg.text);
    if (!text) return { error: 'text_invalid' };
    this.excuses.set(p.id, { id: this._uniqueExcuseId(), text, authorId: p.id });
    this.log(`room ${this.code} r${this.roundNo} submit ${p.id} (${this.excuses.size}/${this.matchPlayers().length})`);
    this._checkEarlyEnd(now);
    return { ack: { t: 'ack', what: 'submit', match_id: msg.match_id, round_no: msg.round_no } };
  }

  vote(p, msg, now) {
    if (!isInt(msg.match_id) || !isInt(msg.round_no) || typeof msg.excuse_id !== 'string') return { error: 'bad_message' };
    if (!p.inMatch) return { error: 'not_in_match' };
    if (msg.match_id !== this.matchId || msg.round_no !== this.roundNo) return { error: 'stale' };
    if (this.phase !== 'vote' || now >= this.deadline) return { error: 'wrong_phase' };
    if (this.votes.has(p.id)) return { error: 'already_voted' };
    const ex = this._excuseById(msg.excuse_id);
    if (!ex) return { error: 'unknown_excuse' };
    if (ex.authorId === p.id) return { error: 'own_excuse' };
    this.votes.set(p.id, ex.id);
    this.log(`room ${this.code} r${this.roundNo} vote ${p.id} (${this.votes.size}/${this._voters().length})`);
    this._checkEarlyEnd(now);
    return { ack: { t: 'ack', what: 'vote', match_id: msg.match_id, round_no: msg.round_no } };
  }

  // ---------- time ----------

  /** Advance deadlines. Returns true when the state changed. */
  tick(now) {
    let changed = false;
    const before = this.phase;
    // a disconnect grace period may have expired since the last check
    if (this.phase === 'write' || this.phase === 'vote') this._checkEarlyEnd(now);
    if (this.phase !== before) changed = true;
    if (this.phase === 'write' && now >= this.deadline) {
      this._endWrite(now);
      changed = true;
    }
    if (this.phase === 'vote' && now >= this.deadline) {
      this._reveal();
      changed = true;
    }
    if (this.phase === 'lobby') {
      const seats = this.players.length;
      this.players = this.players.filter(
        (p) => p.isHost || p.conn || p.disconnectedAt === null || now - p.disconnectedAt < this.cfg.lobbyGhostMs,
      );
      if (this.players.length !== seats) {
        this.log(`room ${this.code} dropped ${seats - this.players.length} disconnected lobby seat(s)`);
        changed = true;
      }
    }
    return changed;
  }

  // ---------- internals ----------

  _resetRound() {
    this.excuses = new Map();
    this.order = [];
    this.votes = new Map();
    this.revealData = null;
    this.deadline = 0;
    this.phaseMs = 0;
  }

  _uniqueExcuseId() {
    let id;
    do id = newExcuseId(); while (this._excuseById(id));
    return id;
  }

  _excuseById(id) {
    for (const ex of this.excuses.values()) if (ex.id === id) return ex;
    return null;
  }

  _startRound(n, now) {
    this._resetRound();
    this.roundNo = n;
    this.card = this.deck[n - 1];
    this.phase = 'write';
    this.phaseMs = this.cfg.writeMs;
    this.deadline = now + this.cfg.writeMs;
    this.log(`room ${this.code} m${this.matchId} r${n}/${this.roundsTotal} write (${this.card.id})`);
  }

  _endWrite(now) {
    if (this.excuses.size < 2) {
      this.log(`room ${this.code} r${this.roundNo} vote skipped (${this.excuses.size} excuse(s))`);
      this._reveal(true);
      return;
    }
    this.order = shuffle([...this.excuses.values()].map((e) => e.id), this.randInt);
    this.votes = new Map();
    this.phase = 'vote';
    this.phaseMs = this.cfg.voteMs;
    this.deadline = now + this.cfg.voteMs;
    this.log(`room ${this.code} r${this.roundNo} vote (${this.order.length} excuses)`);
    this._checkEarlyEnd(now);
  }

  /** In-match players with at least one excuse they may vote for. */
  _voters() {
    return this.matchPlayers().filter((p) => {
      for (const ex of this.excuses.values()) if (ex.authorId !== p.id) return true;
      return false;
    });
  }

  /**
   * Counts as present for early-end checks: connected, or dropped less than disconnectGraceMs ago
   * (a page refresh or a short network blip must not end the round for everyone else).
   */
  _present(p, now) {
    if (p.conn) return true;
    return !p.left && p.disconnectedAt !== null && now - p.disconnectedAt < (this.cfg.disconnectGraceMs || 0);
  }

  _checkEarlyEnd(now) {
    if (this.phase === 'write') {
      const live = this.matchPlayers().filter((p) => this._present(p, now));
      if (live.length > 0 && live.every((p) => this.excuses.has(p.id))) {
        this.log(`room ${this.code} r${this.roundNo} everyone wrote, ending early`);
        this._endWrite(now);
      }
    } else if (this.phase === 'vote') {
      const live = this._voters().filter((p) => this._present(p, now));
      if (live.length > 0 && live.every((p) => this.votes.has(p.id))) {
        this.log(`room ${this.code} r${this.roundNo} everyone voted, ending early`);
        this._reveal();
      }
    }
  }

  _reveal(skipped = false) {
    const key = `${this.matchId}:${this.roundNo}`;
    const counts = new Map();
    for (const ex of this.excuses.values()) counts.set(ex.id, 0);
    if (!skipped) for (const exId of this.votes.values()) counts.set(exId, (counts.get(exId) || 0) + 1);

    const gained = {};
    for (const p of this.matchPlayers()) gained[p.id] = 0;
    for (const ex of this.excuses.values()) gained[ex.authorId] = counts.get(ex.id);

    if (this.scoredKey !== key) {
      this.scoredKey = key;
      for (const [authorId, pts] of Object.entries(gained)) {
        const p = this.player(authorId);
        if (p) p.score += pts;
      }
    }

    const max = Math.max(0, ...counts.values());
    const order = this.order.length ? this.order : [...this.excuses.values()].map((e) => e.id);
    this.revealData = {
      skipped,
      gained,
      excuses: order.map((id) => {
        const ex = this._excuseById(id);
        const author = this.player(ex.authorId);
        const votes = counts.get(id);
        return { id, text: ex.text, author_id: ex.authorId, author_name: author ? author.name : '', votes, top: max > 0 && votes === max };
      }),
    };
    this.phase = 'reveal';
    this.deadline = 0;
    this.phaseMs = 0;
    this.log(`room ${this.code} r${this.roundNo} reveal${skipped ? ' (skipped vote)' : ''}: ${this.votes.size} vote(s)`);
  }

  _final() {
    const ranked = this.matchPlayers()
      .map((p, seat) => ({ p, seat }))
      .sort((a, b) => b.p.score - a.p.score || a.seat - b.seat)
      .map((x) => x.p);
    const top = ranked.length ? ranked[0].score : 0;
    this.finalData = {
      ranking: ranked.map((p) => ({
        id: p.id, name: p.name, score: p.score,
        rank: 1 + ranked.filter((q) => q.score > p.score).length,
      })),
      winners: ranked.filter((p) => p.score === top).map((p) => p.id),
    };
    this._resetRound();
    this.phase = 'final';
    this.card = null;
    this.log(`room ${this.code} m${this.matchId} final: winners ${this.finalData.winners.join(',')} with ${top}`);
  }

  // ---------- views ----------

  /** Personalised state snapshot for one seat (see ARCHITECTURE.md). */
  stateFor(me, now) {
    const timed = this.phase === 'write' || this.phase === 'vote';
    const s = {
      t: 'state',
      room: this.code,
      join_url: this.joinUrl,
      phase: this.phase,
      match_id: this.matchId,
      round_no: this.roundNo,
      rounds_total: this.roundsTotal,
      time_left_ms: timed ? Math.max(0, Math.round(this.deadline - now)) : 0,
      phase_ms: timed ? this.phaseMs : 0,
      min_players: this.cfg.minPlayers,
      capacity: this.cfg.capacity,
      host_id: this.hostId,
      host_connected: !!(this.host && this.host.conn),
      me: { id: me.id, name: me.name, score: me.score, is_host: me.isHost },
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
        connected: !!p.conn,
        is_host: p.isHost,
        in_match: p.inMatch,
        done: this.phase === 'write' ? this.excuses.has(p.id) : this.phase === 'vote' ? this.votes.has(p.id) : false,
      })),
      card: this.card && this.phase !== 'lobby' && this.phase !== 'final'
        ? { id: this.card.id, title: this.card.title, prompt: this.card.prompt, image: this.card.image, alt: this.card.alt }
        : null,
    };
    if (this.phase === 'write') {
      const mine = this.excuses.get(me.id);
      s.write = { submitted: this.excuses.size, total: this.matchPlayers().length, mine: mine ? mine.text : null };
    } else if (this.phase === 'vote') {
      s.vote = {
        excuses: this.order.map((id) => {
          const ex = this._excuseById(id);
          return { id, text: ex.text, mine: ex.authorId === me.id };
        }),
        voted: this.votes.size,
        total: this._voters().length,
        my_vote: this.votes.get(me.id) || null,
      };
    } else if (this.phase === 'reveal' && this.revealData) {
      s.reveal = {
        excuses: this.revealData.excuses,
        skipped: this.revealData.skipped,
        gained: this.revealData.gained,
        last_round: this.roundNo >= this.roundsTotal,
        waiting_for_host: !(this.host && this.host.conn),
      };
    } else if (this.phase === 'final' && this.finalData) {
      s.final = this.finalData;
    }
    return s;
  }

  broadcast(now) {
    for (const p of this.players) if (p.conn) p.conn.send(this.stateFor(p, now));
  }

  summary() {
    return { exists: true, phase: this.phase, players: this.players.length, capacity: this.cfg.capacity };
  }
}

module.exports = { Room, ALLOWED_ROUNDS, CLOSE_REPLACED, shuffle };
