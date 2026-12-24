'use strict';
// The game's rooms + guest web page as a "mount": request and socket handlers with no server of their own.
// server.js wraps it in a standalone HTTP(S) server (base path ''); the shared Othman Productions Multiplayer
// Server plugs the same mount in under /v1/shino-othrek (see its games/shino-othrek.js).

const fs = require('node:fs');
const path = require('node:path');
const { RoomManager } = require('./rooms');
const { loadCards } = require('./deck');
const { errorMsg } = require('./messages');

const MAX_PAYLOAD = 8 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "font-src 'self'",
  "script-src 'self'",
  "connect-src 'self' ws: wss:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function cacheControl(ext) {
  if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico'].includes(ext)) return 'public, max-age=86400';
  if (['.ttf', '.otf', '.woff', '.woff2'].includes(ext)) return 'public, max-age=604800';
  return 'no-cache';
}

/** Resolve a URL sub-path inside root, or null if it escapes root or is not allowed. */
function safeJoin(root, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (rel.includes('\0') || rel.includes('\\')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((s) => s === '..' || s === '.' || s.startsWith('.'))) return null; // also hides dotfiles
  const full = path.resolve(root, ...parts);
  const base = path.resolve(root);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(res.req.method === 'HEAD' ? undefined : buf);
}

function serveFile(req, res, file, extraHeaders = {}) {
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext];
  if (!type) return send(res, 404, 'not found');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'not found');
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': type,
      'Cache-Control': cacheControl(ext),
      'ETag': etag,
      'Last-Modified': st.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

/** Public base URL of a request ("https://host"), from the proxy headers when there are any. */
function originOf(req) {
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = fwd || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return /^[A-Za-z0-9.:[\]-]+$/.test(host) ? `${proto}://${host}` : '';
}

/**
 * @param {object} o
 * @param {string} o.contentDir  cards.json + art
 * @param {string} o.fontsDir
 * @param {string} [o.publicDir] guest web client
 * @param {string} [o.base]      path prefix the mount lives under ('' or '/v1/shino-othrek')
 * @param {string} [o.publicUrl] full base for join links; empty = taken from the first request (+ base)
 * @param {object} [o.config]    RoomManager config overrides
 * @param {function} [o.log]
 * @param {number} [o.heartbeatMs]  0 = the host server pings sockets itself
 * @param {number} [o.tickMs]
 * @param {object} [o.rateLimit]  {burst, perSecond}
 */
function createMount(o) {
  const log = o.log || ((line) => console.log(`${new Date().toISOString()} ${line}`));
  const publicDir = o.publicDir || path.join(__dirname, '..', 'public');
  const base = String(o.base || '').replace(/\/+$/, '');
  const cards = o.cards || loadCards(o.contentDir);
  const manager = new RoomManager({ cards, config: o.config, publicUrl: o.publicUrl, log });
  const heartbeatMs = o.heartbeatMs === undefined ? 15000 : o.heartbeatMs;
  const tickMs = o.tickMs || 100;
  const rate = { burst: 30, perSecond: 10, ...(o.rateLimit || {}) };
  const sockets = new Set();
  const pageHeaders = { 'Content-Security-Policy': CSP, 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
  const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8').split('__BASE__').join(base);

  function learnPublicUrl(req) {
    if (manager.publicUrl) return;
    const origin = originOf(req);
    if (origin) manager.publicUrl = origin + base;
  }

  /** Handle a GET/HEAD for `pathname` (already without the base prefix). */
  function handleRequest(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
    let m;
    if ((m = /^\/api\/room\/([^/]{1,16})\/?$/.exec(pathname))) return send(res, 200, manager.roomInfo(m[1]));
    if (pathname === '' || pathname === '/' || pathname === '/index.html' || /^\/j\/[A-Za-z]{1,8}\/?$/.test(pathname)) {
      return send(res, 200, Buffer.from(indexHtml), { ...pageHeaders, 'Content-Type': 'text/html; charset=utf-8' });
    }
    if (pathname.startsWith('/content/')) {
      const f = safeJoin(o.contentDir, pathname.slice('/content/'.length));
      return f ? serveFile(req, res, f) : send(res, 404, 'not found');
    }
    if (pathname.startsWith('/fonts/')) {
      const f = safeJoin(o.fontsDir, pathname.slice('/fonts/'.length));
      return f ? serveFile(req, res, f) : send(res, 404, 'not found');
    }
    const f = safeJoin(publicDir, pathname.slice(1));
    if (f && f !== path.resolve(publicDir)) return serveFile(req, res, f);
    return send(res, 404, 'not found');
  }

  /** A WebSocket that reached the game's /ws path. */
  function handleConnection(ws, req) {
    if (req) learnPublicUrl(req);
    sockets.add(ws);
    const conn = {
      send(obj) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
      },
      close(code, reason) {
        try { ws.close(code, reason); } catch { ws.terminate(); }
      },
    };
    manager.connect(conn);
    ws.isAlive = true;
    let tokens = rate.burst;
    let last = Date.now();
    let strikes = 0;

    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => {
      ws.isAlive = true;
      if (data.length > MAX_PAYLOAD) return ws.close(1009, 'too big');
      const t = Date.now();
      tokens = Math.min(rate.burst, tokens + ((t - last) / 1000) * rate.perSecond);
      last = t;
      if (tokens < 1) {
        strikes += 1;
        if (strikes === 1 || strikes % 20 === 0) conn.send(errorMsg('rate_limited'));
        if (strikes > 200) ws.close(1008, 'rate limit');
        return;
      }
      tokens -= 1;
      if (isBinary) return conn.send(errorMsg('bad_message'));
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return conn.send(errorMsg('bad_message'));
      }
      try {
        manager.handle(conn, msg);
      } catch (err) {
        log(`error handling ${typeof msg?.t === 'string' ? msg.t.slice(0, 20) : '?'}: ${err && err.stack}`);
        conn.send(errorMsg('bad_message'));
      }
    });
    ws.on('close', () => {
      sockets.delete(ws);
      manager.disconnect(conn);
    });
    ws.on('error', () => { /* close follows */ });
  }

  const heartbeat = heartbeatMs > 0 ? setInterval(() => {
    for (const ws of sockets) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* closing */ }
    }
  }, heartbeatMs) : null;
  const ticker = setInterval(() => {
    try { manager.tick(); } catch (err) { log(`tick error: ${err && err.stack}`); }
  }, tickMs);
  if (heartbeat) heartbeat.unref();
  ticker.unref();

  return {
    manager,
    base,
    handleRequest,
    handleConnection,
    stats() {
      let players = 0;
      for (const r of manager.rooms.values()) players += r.players.filter((p) => p.conn).length;
      return { rooms: manager.rooms.size, players };
    },
    close() {
      if (heartbeat) clearInterval(heartbeat);
      clearInterval(ticker);
      for (const ws of sockets) ws.terminate();
      sockets.clear();
    },
  };
}

module.exports = { createMount, safeJoin, send, MAX_PAYLOAD };
