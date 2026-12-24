// شنو عذرك؟ guest client. Plain JS, no build step. All player text goes through textContent.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  // Path prefix the page is served under ('' on the game's own server, '/v1/shino-othrek' on the shared one).
  const BASE = ((document.querySelector('meta[name="op-base"]') || {}).content || '').replace(/\/+$/, '');
  const CODE_RE = /^[BCDFGHJKMNPQRSTVWXYZ]{4}$/;
  const MAX_CHARS = 140;
  const NAME_MAX = 20;
  const cps = (s) => [...s].length;
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const session = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const tokenKey = (code) => 'shino:' + code;

  const S = {
    code: null, // room code
    name: store.get('shino:name') || '',
    token: null,
    myId: null,
    ws: null,
    action: null, // 'resume' | 'join'
    halted: true, // true = do not auto-reconnect
    retry: 0,
    retryTimer: null,
    pollTimer: null,
    lastMsgAt: 0,
    state: null,
    key: '', // match:round:phase currently rendered
    selected: null,
    sending: false,
    deadline: 0,
    phaseMs: 0,
    imgFor: '',
  };

  // ---------- small DOM helpers ----------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  const screens = ['join', 'msg', 'lobby', 'write', 'vote', 'reveal', 'final'];
  let current = '';
  function show(name) {
    if (current === name) return;
    current = name;
    for (const s of screens) $('s-' + s).hidden = s !== name;
    if (name !== 'write') $('composer').hidden = true;
    window.scrollTo(0, 0);
  }

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
  }

  function banner(text) {
    const b = $('banner');
    if (!text) { b.hidden = true; return; }
    b.textContent = text;
    b.hidden = false;
  }

  function message({ icon = '⏳', title, text = '', button = null, onButton = null }) {
    $('msg-icon').textContent = icon;
    $('msg-title').textContent = title;
    $('msg-text').textContent = text;
    $('msg-code').textContent = S.code || '';
    $('msg-code').parentElement.hidden = !S.code;
    const b = $('msg-btn');
    b.hidden = !button;
    if (button) {
      b.textContent = button;
      b.onclick = onButton;
    }
    show('msg');
  }

  // ---------- join screen ----------

  function showJoin(errorText) {
    const codeIn = $('join-code');
    const fromUrl = codeFromUrl();
    codeIn.value = S.code || fromUrl || '';
    codeIn.readOnly = !!(fromUrl && S.code === fromUrl);
    $('join-name').value = S.name || '';
    $('join-error').hidden = !errorText;
    $('join-error').textContent = errorText || '';
    $('join-btn').disabled = false;
    $('join-btn').textContent = 'ادخل الغرفة';
    banner(null);
    show('join');
  }

  function codeFromUrl() {
    const m = /\/j\/([A-Za-z]{4})\/?$/.exec(location.pathname);
    if (!m) return null;
    const c = m[1].toUpperCase();
    return CODE_RE.test(c) ? c : null;
  }

  $('join-code').addEventListener('input', (e) => {
    const v = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (v !== e.target.value) e.target.value = v;
  });

  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('join-code').value.trim().toUpperCase();
    const name = $('join-name').value.replace(/\s+/g, ' ').trim();
    if (!CODE_RE.test(code)) return showJoin('الكود لازم ٤ حروف إنجليزية، مثل BKMX.');
    if (cps(name) < 1 || cps(name) > NAME_MAX) {
      $('join-error').textContent = 'اكتب اسمك (من حرف لين ٢٠ حرف).';
      $('join-error').hidden = false;
      return;
    }
    S.code = code;
    S.name = name;
    store.set('shino:name', name);
    $('join-btn').disabled = true;
    $('join-btn').textContent = 'جاري الدخول…';
    const saved = store.get(tokenKey(code));
    if (saved) {
      S.token = saved;
      connect('resume');
    } else {
      connect('join');
    }
  });

  // ---------- connection ----------

  function wsUrl() {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + BASE + '/ws';
  }

  function send(obj) {
    if (S.ws && S.ws.readyState === WebSocket.OPEN) {
      S.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function dropSocket() {
    const ws = S.ws;
    S.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  function connect(action) {
    S.action = action;
    S.halted = false;
    clearTimeout(S.retryTimer);
    dropSocket();
    let ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    S.ws = ws;
    ws.onopen = () => {
      S.lastMsgAt = performance.now();
      if (S.action === 'resume') send({ t: 'resume', room: S.code, token: S.token });
      else send({ t: 'join', room: S.code, name: S.name });
    };
    ws.onmessage = (e) => {
      S.lastMsgAt = performance.now();
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m && typeof m === 'object') onMessage(m);
    };
    ws.onclose = (e) => {
      if (S.ws !== ws) return;
      S.ws = null;
      if (e.code === 4001) {
        // Same seat opened in another tab/phone.
        S.halted = true;
        banner(null);
        message({
          icon: '📱', title: 'فتحت اللعبة بمكان ثاني',
          text: 'هالصفحة وقفت لأنك دخلت من تاب أو تلفون ثاني.',
          button: 'كمّل هني', onButton: () => { message({ title: 'جاري الاتصال…' }); connect('resume'); },
        });
        return;
      }
      if (S.halted) return;
      if (!S.token) {
        // Lost while joining (no seat yet).
        showJoin('ما قدرنا نوصل للسيرفر. جرّب مرة ثانية.');
        S.halted = true;
        return;
      }
      scheduleReconnect();
    };
    ws.onerror = () => { /* close follows */ };
  }

  function scheduleReconnect() {
    if (S.halted) return;
    clearTimeout(S.retryTimer);
    const delay = Math.min(10000, 500 * 2 ** S.retry) + Math.random() * 300;
    S.retry = Math.min(S.retry + 1, 6);
    banner('انقطع الاتصال… قاعدين نرجّعك');
    S.retryTimer = setTimeout(() => {
      if (S.halted) return;
      connect('resume');
    }, delay);
  }

  function reconnectNow() {
    if (S.halted || !S.token) return;
    if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;
    S.retry = 0;
    connect('resume');
  }

  // keep-alive and dead-socket detection
  setInterval(() => {
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return;
    // Dead only if our last ping got no answer. (A hidden tab runs this timer once a minute, so a plain
    // "nothing heard for 45 s" check would kill healthy sockets in the background.)
    if (S.pingAt > S.lastMsgAt && performance.now() - S.pingAt > 15000) {
      // Silent dead socket: drop it and resume on a fresh one.
      dropSocket();
      if (S.token) scheduleReconnect();
      return;
    }
    if (!(S.pingAt > S.lastMsgAt) && send({ t: 'ping' })) S.pingAt = performance.now();
  }, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reconnectNow(); });
  window.addEventListener('online', reconnectNow);
  window.addEventListener('pageshow', (e) => { if (e.persisted) reconnectNow(); });

  // ---------- room polling while a match is running ----------

  function startPolling() {
    stopPolling();
    const tick = async () => {
      try {
        const r = await fetch(BASE + '/api/room/' + encodeURIComponent(S.code), { cache: 'no-store' });
        const info = await r.json();
        if (!info.exists) {
          stopPolling();
          message({ icon: '🚪', title: 'الغرفة مو موجودة', text: 'يمكن الهوست سكّرها.', button: 'ادخل غرفة ثانية', onButton: goHome });
          return;
        }
        if (info.phase === 'lobby') {
          stopPolling();
          message({ title: 'الغرفة رجعت تستقبل! داخلين…' });
          connect('join');
          return;
        }
      } catch { /* network hiccup: try again next tick */ }
      S.pollTimer = setTimeout(tick, 4000);
    };
    S.pollTimer = setTimeout(tick, 4000);
  }

  function stopPolling() {
    clearTimeout(S.pollTimer);
    S.pollTimer = null;
  }

  function goHome() {
    S.halted = true;
    dropSocket();
    stopPolling();
    S.code = null;
    S.token = null;
    history.replaceState(null, '', BASE + '/');
    showJoin();
  }

  // ---------- messages from the server ----------

  function onMessage(m) {
    switch (m.t) {
      case 'welcome': return onWelcome(m);
      case 'state': return onState(m);
      case 'ack': return onAck(m);
      case 'error': return onError(m);
      default: return undefined;
    }
  }

  function onWelcome(m) {
    S.code = m.room;
    S.myId = m.player_id;
    S.token = m.token;
    S.retry = 0;
    S.action = 'resume';
    store.set(tokenKey(m.room), m.token);
    stopPolling();
    banner(null);
    if (location.pathname !== BASE + '/j/' + m.room) history.replaceState(null, '', BASE + '/j/' + m.room);
  }

  function onAck(m) {
    S.sending = false;
    if (m.what === 'submit') session.del(draftKey());
    if (S.state) render(S.state);
  }

  function onError(m) {
    const text = typeof m.message === 'string' ? m.message : 'صار خطأ';
    const seated = !!S.myId;
    switch (m.code) {
      case 'bad_token':
        store.del(tokenKey(S.code));
        S.token = null;
        S.myId = null;
        S.halted = true;
        dropSocket();
        return showJoin('الجلسة انتهت، ادخل باسمك من جديد.');
      case 'room_not_found':
        store.del(tokenKey(S.code));
        S.token = null;
        S.myId = null;
        S.halted = true;
        dropSocket();
        if (seated) return message({ icon: '🚪', title: 'الغرفة تسكّرت', text, button: 'ادخل غرفة ثانية', onButton: goHome });
        return showJoin(text);
      case 'room_full':
      case 'name_taken':
      case 'name_invalid':
        S.halted = true;
        dropSocket();
        return showJoin(text);
      case 'match_in_progress':
        S.halted = true;
        dropSocket();
        message({ icon: '⏳', title: 'الماتش بادي، استنى الماتش الياي', text: 'بندخلك أول ما يخلص الماتش.' });
        return startPolling();
      case 'text_invalid':
        S.sending = false;
        $('w-err').textContent = text;
        if (S.state) render(S.state);
        return undefined;
      default:
        S.sending = false;
        if (S.state) render(S.state);
        return toast(text);
    }
  }

  // ---------- rendering ----------

  function onState(s) {
    S.state = s;
    S.myId = s.me && s.me.id;
    if (s.phase === 'write' || s.phase === 'vote') {
      S.deadline = performance.now() + (s.time_left_ms || 0);
      S.phaseMs = s.phase_ms || 1;
    } else {
      S.deadline = 0;
    }
    render(s);
  }

  function inMatch(s) {
    const me = s.players.find((p) => p.id === s.me.id);
    return !!(me && me.in_match);
  }

  function render(s) {
    const key = `${s.match_id}:${s.round_no}:${s.phase}`;
    const fresh = key !== S.key;
    if (fresh) {
      S.key = key;
      S.selected = null;
      S.sending = false;
    }
    if (s.phase !== 'lobby' && !inMatch(s)) {
      message({ icon: '⏳', title: 'الماتش بادي، استنى الماتش الياي', text: 'إنت بالغرفة، وبتلعب أول ما يبدأ الماتش الياي.' });
      return;
    }
    switch (s.phase) {
      case 'lobby': renderLobby(s); break;
      case 'write': renderWrite(s, fresh); break;
      case 'vote': renderVote(s, fresh); break;
      case 'reveal': renderReveal(s, fresh); break;
      case 'final': renderFinal(s, fresh); break;
      default: break;
    }
  }

  function playerRow(p, s, extra) {
    const li = el('li');
    if (p.id === s.me.id) li.classList.add('me');
    if (!p.connected) li.classList.add('off');
    li.appendChild(el('span', 'dot'));
    li.appendChild(el('span', 'nm', p.name + (p.id === s.me.id ? ' (إنت)' : '')));
    if (p.is_host) li.appendChild(el('span', 'tagchip', 'الهوست'));
    if (extra) li.appendChild(extra);
    return li;
  }

  function renderLobby(s) {
    $('lobby-me').textContent = s.me.name;
    $('lobby-code').textContent = s.room;
    $('lobby-count').textContent = `${s.players.length}/${s.capacity}`;
    const list = $('lobby-list');
    clear(list);
    for (const p of s.players) list.appendChild(playerRow(p, s));
    const connected = s.players.filter((p) => p.connected).length;
    let wait;
    if (!s.host_connected) wait = 'الهوست طلع شوي… ننطره يرجع';
    else if (connected < s.min_players) wait = `ننطر لاعبين… لازم ${s.min_players} على الأقل`;
    else wait = 'ننطر الهوست يبلّش…';
    $('lobby-wait').textContent = wait;
    show('lobby');
  }

  function roundLabel(s) {
    return `الجولة ${s.round_no} من ${s.rounds_total}`;
  }

  function setScene(card) {
    const img = $('w-img');
    const ph = $('w-ph');
    if (S.imgFor === card.id) return;
    S.imgFor = card.id;
    ph.hidden = true;
    img.hidden = false;
    img.alt = card.alt || card.title || '';
    img.onerror = () => {
      img.hidden = true;
      ph.textContent = card.title || '';
      ph.hidden = false;
    };
    img.src = BASE + '/content/' + card.image;
  }

  const draftKey = () => (S.state ? `shino:draft:${S.code}:${S.state.match_id}:${S.state.round_no}` : 'shino:draft');

  function renderWrite(s, fresh) {
    $('w-round').textContent = roundLabel(s);
    if (s.card) {
      setScene(s.card);
      $('w-prompt').textContent = s.card.prompt;
    }
    $('w-count').textContent = `${s.write.submitted} من ${s.write.total} دزّوا`;
    const mine = s.write.mine;
    const composer = $('composer');
    const ta = $('w-text');
    if (fresh) {
      ta.value = session.get(draftKey()) || '';
      $('w-err').textContent = '';
    }
    show('write');
    if (mine !== null && mine !== undefined) {
      $('w-sent').hidden = false;
      $('w-mine').textContent = mine;
      if (!composer.hidden) {
        composer.hidden = true;
        ta.blur();
      }
    } else {
      $('w-sent').hidden = true;
      composer.hidden = false;
    }
    updateCounter();
    $('w-btn').disabled = S.sending || cps(ta.value.trim()) === 0;
    $('w-btn').textContent = S.sending ? 'يدزّ…' : 'دزّ عذرك';
    layoutComposer();
    startClock();
  }

  function updateCounter() {
    const ta = $('w-text');
    const n = cps(ta.value);
    const left = MAX_CHARS - n;
    const c = $('w-left');
    c.textContent = String(left);
    c.classList.toggle('low', left <= 15);
  }

  $('w-text').addEventListener('input', () => {
    const ta = $('w-text');
    const chars = [...ta.value];
    if (chars.length > MAX_CHARS) ta.value = chars.slice(0, MAX_CHARS).join('');
    session.set(draftKey(), ta.value);
    $('w-err').textContent = '';
    updateCounter();
    $('w-btn').disabled = S.sending || cps(ta.value.trim()) === 0;
    autoGrow();
  });

  function autoGrow() {
    const ta = $('w-text');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight + 6, window.innerHeight * 0.3) + 'px';
    layoutComposer();
  }

  $('w-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const s = S.state;
    if (!s || s.phase !== 'write' || S.sending) return;
    const text = $('w-text').value.trim();
    if (cps(text) < 1) { $('w-err').textContent = 'اكتب عذرك أول!'; return; }
    if (cps(text) > MAX_CHARS) { $('w-err').textContent = 'العذر أطول من ١٤٠ حرف.'; return; }
    if (!send({ t: 'submit', match_id: s.match_id, round_no: s.round_no, text })) {
      toast('الاتصال مقطوع، بنرجّعك وجرّب مرة ثانية.');
      return;
    }
    S.sending = true;
    $('w-btn').disabled = true;
    $('w-btn').textContent = 'يدزّ…';
  });

  // Keep the composer above the on-screen keyboard (iOS Safari does not resize the layout viewport).
  function layoutComposer() {
    const root = document.documentElement;
    const vv = window.visualViewport;
    let kb = 0;
    if (vv) kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    root.style.setProperty('--kb', kb + 'px');
    document.body.classList.toggle('kb-open', kb > 80);
    const c = $('composer');
    root.style.setProperty('--composer-h', (c.hidden ? 0 : c.offsetHeight) + 'px');
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', layoutComposer);
    window.visualViewport.addEventListener('scroll', layoutComposer);
  }
  window.addEventListener('resize', layoutComposer);
  $('w-text').addEventListener('focus', () => setTimeout(() => { layoutComposer(); $('w-prompt').scrollIntoView({ block: 'nearest' }); }, 300));

  function renderVote(s, fresh) {
    $('v-round').textContent = roundLabel(s);
    $('v-prompt').textContent = s.card ? s.card.prompt : '';
    $('v-count').textContent = `${s.vote.voted} من ${s.vote.total} صوّتوا`;
    const list = $('v-list');
    const myVote = s.vote.my_vote;
    if (fresh || list.childElementCount !== s.vote.excuses.length) {
      clear(list);
      for (const ex of s.vote.excuses) {
        const li = el('li');
        const b = el('button', 'card');
        b.type = 'button';
        b.dataset.id = ex.id;
        b.appendChild(el('span', 'txt', ex.text));
        if (ex.mine) {
          b.classList.add('mine');
          b.disabled = true;
          b.appendChild(document.createElement('br'));
          b.appendChild(el('span', 'badge mine-b', 'هذا عذرك'));
          b.setAttribute('aria-label', 'هذا عذرك: ' + ex.text);
        } else {
          b.addEventListener('click', () => {
            if (S.state.vote.my_vote || S.sending) return;
            S.selected = ex.id;
            render(S.state);
          });
        }
        li.appendChild(b);
        list.appendChild(li);
      }
    }
    for (const b of list.querySelectorAll('button.card')) {
      const id = b.dataset.id;
      const mine = b.classList.contains('mine');
      b.classList.toggle('selected', !myVote && S.selected === id);
      b.classList.toggle('voted', myVote === id);
      b.setAttribute('aria-pressed', String(S.selected === id || myVote === id));
      if (!mine) b.disabled = !!myVote;
      const had = b.querySelector('.vote-b');
      if (myVote === id && !had) {
        b.appendChild(document.createElement('br'));
        b.appendChild(el('span', 'badge vote-b', 'صوتك'));
      }
    }
    const canVote = s.vote.excuses.some((e) => !e.mine);
    $('v-btn').hidden = !!myVote || !canVote;
    $('v-done').hidden = !myVote;
    $('v-btn').disabled = !S.selected || S.sending;
    $('v-btn').textContent = S.sending ? 'يثبّت…' : 'ثبّت صوتك';
    $('v-help').textContent = myVote ? 'ننطر الباقين يصوّتون…' : 'اختار أحلى عذر (مو عذرك)';
    show('vote');
    startClock();
  }

  $('v-btn').addEventListener('click', () => {
    const s = S.state;
    if (!s || s.phase !== 'vote' || !S.selected || S.sending) return;
    if (!send({ t: 'vote', match_id: s.match_id, round_no: s.round_no, excuse_id: S.selected })) {
      toast('الاتصال مقطوع، بنرجّعك وجرّب مرة ثانية.');
      return;
    }
    S.sending = true;
    render(s);
  });

  function rankList(players, scoreOf) {
    const sorted = players.slice().sort((a, b) => scoreOf(b) - scoreOf(a));
    return sorted.map((p) => ({ p, rank: 1 + sorted.filter((q) => scoreOf(q) > scoreOf(p)).length }));
  }

  function renderReveal(s, fresh) {
    $('r-round').textContent = `نتايج ${roundLabel(s)}`;
    const rv = s.reveal;
    if (fresh) {
      $('r-skipped').hidden = !rv.skipped;
      const list = $('r-list');
      clear(list);
      for (const ex of rv.excuses) {
        const li = el('li');
        const card = el('div', 'card reveal');
        if (ex.top) {
          card.classList.add('top');
          card.appendChild(el('span', 'crown', '👑'));
        }
        if (ex.author_id === s.me.id) card.classList.add('me-author');
        card.appendChild(el('p', 'txt', ex.text));
        const meta = el('div', 'meta');
        meta.appendChild(el('span', 'author', '— ' + ex.author_name + (ex.author_id === s.me.id ? ' (إنت)' : '')));
        meta.appendChild(el('span', 'votes', ex.votes === 1 ? 'صوت واحد' : `${ex.votes} أصوات`));
        card.appendChild(meta);
        li.appendChild(card);
        list.appendChild(li);
      }
      const board = $('r-board');
      clear(board);
      for (const { p, rank } of rankList(s.players.filter((x) => x.in_match), (x) => x.score)) {
        const li = el('li');
        if (p.id === s.me.id) li.classList.add('me');
        li.appendChild(el('span', 'rk', rank));
        li.appendChild(el('span', 'nm', p.name));
        const g = rv.gained ? rv.gained[p.id] || 0 : 0;
        if (g > 0) {
          const plus = el('span', 'plus', '+' + g);
          plus.dir = 'ltr';
          li.appendChild(plus);
        }
        li.appendChild(el('span', 'sc', p.score));
        board.appendChild(li);
      }
    }
    let wait;
    if (rv.waiting_for_host) wait = 'الهوست طلع… الجولة الياية تبدأ لمّا يرجع';
    else if (rv.last_round) wait = 'الهوست بيطلّع النتيجة النهائية…';
    else wait = 'الهوست بيكمّل…';
    $('r-wait').textContent = wait;
    show('reveal');
  }

  function renderFinal(s, fresh) {
    if (!fresh && current === 'final') return;
    const f = s.final;
    const names = f.winners.map((id) => (f.ranking.find((r) => r.id === id) || {}).name).filter(Boolean);
    const iWon = f.winners.includes(s.me.id);
    $('f-title').textContent = iWon ? (names.length > 1 ? 'مبروك! إنت من الفايزين' : 'مبروك! إنت الفايز') : 'النتيجة النهائية';
    $('f-winners').textContent = (names.length > 1 ? 'تعادل! الفايزين: ' : 'الفايز: ') + names.join('، ');
    const board = $('f-board');
    clear(board);
    for (const r of f.ranking) {
      const li = el('li');
      if (f.winners.includes(r.id)) li.classList.add('win');
      if (r.id === s.me.id) li.classList.add('me');
      li.appendChild(el('span', 'rk', r.rank));
      li.appendChild(el('span', 'nm', r.name + (r.id === s.me.id ? ' (إنت)' : '')));
      li.appendChild(el('span', 'sc', r.score));
      board.appendChild(li);
    }
    show('final');
  }

  // ---------- countdown (local monotonic clock) ----------

  let clockRunning = false;
  function startClock() {
    if (clockRunning) return;
    clockRunning = true;
    const step = () => {
      const s = S.state;
      if (!s || (s.phase !== 'write' && s.phase !== 'vote') || !S.deadline) {
        clockRunning = false;
        return;
      }
      const left = Math.max(0, S.deadline - performance.now());
      const frac = Math.max(0, Math.min(1, left / S.phaseMs));
      const p = s.phase === 'write' ? 'w' : 'v';
      $(p + '-timer').style.transform = `scaleX(${frac})`;
      const secs = $(p + '-secs');
      const sec = Math.ceil(left / 1000);
      if (secs.textContent !== String(sec)) secs.textContent = String(sec);
      secs.classList.toggle('low', sec <= 5);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // ---------- boot ----------

  function boot() {
    const code = codeFromUrl();
    if (code) {
      S.code = code;
      const tok = store.get(tokenKey(code));
      if (tok) {
        S.token = tok;
        message({ title: 'جاري الاتصال…', text: 'نرجّعك لمكانك بالغرفة.' });
        connect('resume');
        return;
      }
    }
    showJoin();
    if (code) $('join-name').focus();
  }

  boot();
})();
