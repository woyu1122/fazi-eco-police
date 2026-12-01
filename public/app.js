/* 外來種警察｜前端：只負責顯示伺服器狀態與送出操作，所有判定在伺服器 */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const params = new URLSearchParams(location.search);

  let DATA = null, SP = new Map(), CH = new Map();
  let state = null, prev = null, me = null, code = null;
  let rangSeq = -1;

  // ---------- 玩家身分（斷線重連用） ----------
  // 每個分頁一個身分（sessionStorage，重新整理仍保留）；同一房間另存 localStorage，關掉分頁再開也能回到座位
  function newId() { return 'p' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  if (params.has('fresh')) delete sessionStorage.eco_id; // 同一台電腦開多分頁測試用
  function getId(roomCode) {
    if (sessionStorage.eco_id) return sessionStorage.eco_id;
    let id = null;
    try { if (roomCode && !params.has('fresh')) id = localStorage.getItem('eco_room_' + roomCode); } catch {}
    return (sessionStorage.eco_id = id || newId());
  }
  function remember(roomCode) { try { localStorage.setItem('eco_room_' + roomCode, me); } catch {} }
  const store = (k, d) => ({ get v() { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set v(x) { try { localStorage.setItem(k, x); } catch {} } });
  const prefName = store('eco_name', ''), prefCat = store('eco_cat', 'maodan'), prefSound = store('eco_sound', '1');

  const socket = io({ transports: ['websocket', 'polling'] });

  // ---------- 小工具 ----------
  function show(id) {
    for (const s of ['home', 'lobby', 'table']) $('#' + s).hidden = s !== id;
    $('#exitBtn').hidden = id === 'home';
  }
  function cardEl(src, alt, cls = '') { const d = el('div', 'card ' + cls); const i = new Image(); i.src = src; i.alt = alt || ''; i.decoding = 'async'; d.append(i); return d; }
  const charOf = (id) => CH.get(id) || DATA.characters[0];
  const sp = (id) => SP.get(id);
  /** 畫一疊牌：張數越多越厚；top = 最上面那張的圖（不給就是卡背） */
  function drawStack(box, n, top) {
    const layers = n <= 0 ? 0 : Math.min(7, 1 + Math.floor(n / 7));
    box.classList.toggle('empty', layers === 0);
    if (box.childElementCount === layers && box.dataset.top === (top || '')) return;
    box.innerHTML = '';
    box.dataset.top = top || '';
    for (let i = 0; i < layers; i++) {
      const c = el('i');
      const off = (layers - 1 - i);
      c.style.transform = `translate(${off * 1.2}px, ${off * 2.2}px)`;
      if (i === layers - 1 && top) c.style.backgroundImage = `url(${top})`;
      box.append(c);
    }
  }
  function warnPips(box, n, flashNew) {
    box.innerHTML = '';
    for (let i = 0; i < 3; i++) box.append(el('span', 'warn' + (i < n ? ' on' : '') + (flashNew && i === n - 1 ? ' new' : '')));
  }

  // ---------- 音效（WebAudio，不需音檔） ----------
  let ac = null;
  const soundOn = () => prefSound.v === '1';
  function sfx(kind) {
    if (!soundOn()) return;
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      const t = ac.currentTime;
      const tone = (f, d, type = 'sine', v = 0.18, at = 0, f2) => {
        const o = ac.createOscillator(), g = ac.createGain();
        o.type = type; o.frequency.setValueAtTime(f, t + at); if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + at + d);
        g.gain.setValueAtTime(v, t + at); g.gain.exponentialRampToValueAtTime(0.001, t + at + d);
        o.connect(g).connect(ac.destination); o.start(t + at); o.stop(t + at + d + 0.02);
      };
      const noise = (d, v = 0.12, hp = 1200) => {
        const b = ac.createBuffer(1, ac.sampleRate * d, ac.sampleRate), ch = b.getChannelData(0);
        for (let i = 0; i < ch.length; i++) ch[i] = (Math.random() * 2 - 1) * (1 - i / ch.length);
        const s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
        s.buffer = b; f.type = 'highpass'; f.frequency.value = hp; g.gain.value = v;
        s.connect(f).connect(g).connect(ac.destination); s.start(t);
      };
      if (kind === 'flip') noise(0.14, 0.16, 1800);
      if (kind === 'bell') { tone(2093, 1.1, 'sine', 0.22); tone(3136, 0.6, 'sine', 0.07); tone(4186, 0.3, 'sine', 0.03); }
      if (kind === 'capture') { tone(784, 0.12, 'triangle', 0.14); tone(1047, 0.14, 'triangle', 0.14, 0.09); tone(1568, 0.25, 'triangle', 0.12, 0.18); }
      if (kind === 'warning') { tone(180, 0.45, 'sawtooth', 0.1, 0, 110); }
      if (kind === 'turn') tone(880, 0.12, 'sine', 0.08);
      if (kind === 'win') { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.3, 'triangle', 0.14, i * 0.12)); }
    } catch {}
  }
  function refreshSoundBtn() { $('#soundBtn').textContent = soundOn() ? '🔊' : '🔇'; }
  $('#soundBtn').onclick = () => { prefSound.v = soundOn() ? '0' : '1'; refreshSoundBtn(); };

  // ---------- 飛行卡牌動畫 ----------
  function fly(fromEl, toEl, { img, flip = false, dur = 480, rot = 0 } = {}) {
    return new Promise((resolve) => {
      if (!fromEl || !toEl || document.hidden) return resolve();
      const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect();
      if (!a.width || !b.width) return resolve();
      const d = el('div', 'fly');
      d.style.width = b.width + 'px'; d.style.height = b.height + 'px';
      d.style.left = b.left + 'px'; d.style.top = b.top + 'px';
      const face = el('div', 'face'); face.style.backgroundImage = `url(${img})`;
      d.append(face, el('div', 'back'));
      $('#fx').append(d);
      const s = a.height / b.height;
      const dx = a.left + a.width / 2 - (b.left + b.width / 2), dy = a.top + a.height / 2 - (b.top + b.height / 2);
      const anim = d.animate([
        { transform: `perspective(900px) translate(${dx}px, ${dy}px) scale(${s}) rotateY(${flip ? 180 : 0}deg) rotate(0deg)` },
        { transform: `perspective(900px) translate(${dx * 0.4}px, ${dy * 0.4 - 30}px) scale(${(s + 1) / 2 * 1.08}) rotateY(${flip ? 90 : 0}deg) rotate(${rot / 2}deg)`, offset: 0.5 },
        { transform: `perspective(900px) translate(0, 0) scale(1) rotateY(0deg) rotate(${rot}deg)` },
      ], { duration: dur, easing: 'cubic-bezier(.25,.8,.3,1)' });
      let done = false;
      const end = () => { if (done) return; done = true; d.remove(); resolve(); };
      anim.onfinish = end;
      setTimeout(end, dur + 400);
    });
  }

  // ---------- 標題畫面 ----------
  let pickedCat = 'maodan';
  function buildPicker() {
    const box = $('#catPicker');
    box.innerHTML = '';
    pickedCat = CH.has(prefCat.v) ? prefCat.v : 'maodan';
    for (const c of DATA.characters) {
      const b = el('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', c.id === pickedCat);
      b.title = c.name;
      b.append(cardEl(c.img, c.name), el('small', '', esc(c.name)));
      b.onclick = () => { pickedCat = c.id; prefCat.v = c.id; for (const x of box.children) x.setAttribute('aria-checked', x === b); sfx('flip'); };
      box.append(b);
    }
    box.querySelector('[aria-checked="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  function homeMsg(t, ok) { const m = $('#homeMsg'); m.textContent = t || ''; m.className = 'msg' + (ok ? ' ok' : ''); }
  function nickname() { const n = $('#nameInput').value.trim() || '菜鳥警察'; prefName.v = n; return n; }
  function enterRoom(ev, roomCode) {
    me = getId(roomCode);
    socket.emit(ev, { playerId: me, code: roomCode, name: nickname(), cat: pickedCat }, (r) => {
      if (!r || !r.ok) return homeMsg(r ? r.error : '連線失敗，請重試');
      code = r.code;
      remember(code);
      history.replaceState(null, '', '?room=' + code);
    });
  }
  $('#createBtn').onclick = () => enterRoom('create');
  $('#joinBtn').onclick = () => { const c = $('#codeInput').value.trim().toUpperCase(); if (c.length !== 6) return homeMsg('房號是 6 個字'); enterRoom('join', c); };
  $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#joinBtn').click(); });
  $('#joinLinkBtn').onclick = () => enterRoom('join', (params.get('room') || '').toUpperCase());

  // ---------- 等待室 ----------
  $('#copyBtn').onclick = async () => {
    const link = $('#inviteLink').value;
    try { await navigator.clipboard.writeText(link); lobbyMsg('已複製！貼給朋友就能加入', true); }
    catch { $('#inviteLink').select(); lobbyMsg('請複製下面的連結', true); }
  };
  function lobbyMsg(t, ok) { const m = $('#lobbyMsg'); m.textContent = t; m.className = 'msg' + (ok ? ' ok' : ''); }
  $('#startBtn').onclick = () => socket.emit('start', {}, (r) => r && !r.ok && lobbyMsg(r.error));
  $('#exitBtn').onclick = () => { if (state && state.phase === 'playing' && !confirm('確定要離開這一局嗎？')) return; leaveRoom(); };
  function leaveRoom() {
    socket.emit('leave', {}, () => {});
    try { localStorage.removeItem('eco_room_' + code); } catch {}
    code = null; state = prev = null; resetTable();
    $('#endOverlay').hidden = true;
    history.replaceState(null, '', location.pathname);
    params.delete('room');
    setupHome();
    show('home');
  }
  function renderLobby(s) {
    $('#lobbyCode').textContent = s.code;
    $('#inviteLink').value = location.origin + '/?room=' + s.code;
    const box = $('#lobbyPlayers');
    box.innerHTML = '';
    s.players.forEach((p, i) => {
      const d = el('div', 'lseat' + (p.online ? '' : ' off'));
      d.style.animationDelay = i * 60 + 'ms';
      d.append(cardEl(charOf(p.cat).img, charOf(p.cat).name), el('b', '', esc(p.name)));
      if (p.id === s.hostId || p.id === me) d.append(el('span', 'tag', p.id === s.hostId ? (p.id === me ? '房主・你' : '房主') : '你'));
      box.append(d);
    });
    if (s.players.length < 8) { const e = el('div', 'lseat empty'); e.append(el('div', 'card', '+')); box.append(e); }
    const host = s.hostId === me;
    const online = s.players.filter((p) => p.online).length;
    $('#startBtn').hidden = !host;
    $('#startBtn').disabled = online < 2;
  }

  // ---------- 牌桌 ----------
  let pile = [];            // 桌子中央那疊翻開的牌 {seq, sp, rot, dx, dy, wrong}
  let shownSeq = 0;         // 已經畫上桌的最新一張
  let resolvedSeq = 0;      // 已經處理過收容/放槍動畫的那張
  let busy = Promise.resolve();
  function resetTable() { pile = []; shownSeq = 0; resolvedSeq = 0; rangSeq = -1; $('#pile').innerHTML = ''; }
  const rnd = (seed, k) => { const x = Math.sin(seed * 999 + k * 77) * 10000; return x - Math.floor(x); };

  function drawPile(stampFor) {
    const box = $('#pile');
    box.innerHTML = '';
    pile.forEach((c, i) => {
      const top = i === pile.length - 1;
      const d = el('div', 'pcard' + (top ? '' : ' old') + (c.wrong ? ' wrong' : ''));
      d.style.transform = `translate(${c.dx}%, ${c.dy}%) rotate(${c.rot}deg)`;
      const img = new Image(); img.src = sp(c.sp).img; img.alt = sp(c.sp).name + (sp(c.sp).native ? '（原生種）' : '（外來種）');
      d.append(img);
      box.append(d);
    });
    if (stampFor) box.append(el('div', 'stamp ' + (stampFor.good ? 'good' : 'bad'), esc(stampFor.text)));
  }
  function seatDeckEl(id) { return id === me ? $('#myStack') : document.querySelector(`[data-seat="${CSS.escape(id)}"] .mini-deck .stack`) || document.querySelector(`[data-seat="${CSS.escape(id)}"] .avatar`); }
  function seatCapEl(id) { return id === me ? $('#myCapStack') : document.querySelector(`[data-seat="${CSS.escape(id)}"] .avatar`); }
  const nameOf = (s, id) => s.players.find((p) => p.id === id)?.name || '';

  function renderSeats(s) {
    const box = $('#seats');
    box.innerHTML = '';
    const others = s.players.filter((p) => p.id !== me);
    for (const p of others) {
      const d = el('div', 'seat' + (p.id === s.turnId ? ' turn' : '') + (p.online ? '' : ' off'));
      d.dataset.seat = p.id;
      d.append(cardEl(charOf(p.cat).img, charOf(p.cat).name, 'avatar'));
      const info = el('div', 'info');
      info.append(el('div', 'name', esc(p.name)));
      const mini = el('div', 'mini');
      mini.append(el('span', 'chip gold', `${p.captures}/13`));
      const w = el('span', 'warns'); warnPips(w, p.warnings); mini.append(w);
      info.append(mini);
      d.append(info);
      const md = el('div', 'mini-deck'); const st = el('span', 'stack'); drawStack(st, p.hand); md.append(st); md.append(el('span', 'count', p.hand));
      md.querySelector('.count').style.cssText = 'font-size:11px;min-width:24px;right:-8px;bottom:-6px;padding:0 5px';
      d.append(md);
      box.append(d);
    }
  }

  function renderMe(s) {
    const p = s.players.find((q) => q.id === me);
    if (!p) return;
    const c = charOf(p.cat);
    if ($('#myChar').getAttribute('src') !== c.img) { $('#myChar').src = c.img; $('#myChar').alt = c.name; }
    $('#myName').textContent = p.name;
    const before = prev && prev.players.find((q) => q.id === me);
    warnPips($('#myWarns'), p.warnings, before && p.warnings > before.warnings);
    drawStack($('#myStack'), p.hand);
    $('#myCount').textContent = p.hand;
    drawStack($('#myCapStack'), p.captures, p.lastCapture ? sp(p.lastCapture).img : '');
    $('#myCapCount').textContent = `${p.captures}/13`;
    const myTurn = s.phase === 'playing' && s.turnId === me;
    $('#myDeck').classList.toggle('ready', myTurn);
    $('#myDeck').disabled = !myTurn;
    $('#meId').classList.toggle('turn', myTurn);
    if (myTurn && !(prev && prev.turnId === me)) sfx('turn');
  }

  function renderTimer(s) {
    const on = !!s.lastCardDeadline;
    $('#timer').hidden = !on; $('#timerNum').hidden = !on;
    if (!on) return;
    const left = Math.max(0, s.lastCardDeadline - Date.now());
    $('#timerArc').style.strokeDashoffset = String(289 * (1 - left / 5000));
    $('#timerNum').textContent = Math.ceil(left / 1000);
  }

  function renderBell(s) {
    const can = s.phase === 'playing' && s.face && !s.face.resolved && rangSeq !== s.face.seq;
    $('#bell').disabled = !can;
  }

  async function renderTable(s) {
    renderSeats(s);
    renderMe(s);
    renderTimer(s);
    renderBell(s);
    const f = s.face;
    // 新翻開的牌：從翻牌者的牌堆飛到桌子中央並翻面
    if (f && f.seq !== shownSeq) {
      const first = shownSeq === 0 && pile.length === 0 && prev == null;
      shownSeq = f.seq;
      const card = { seq: f.seq, sp: f.sp, rot: Math.round((rnd(f.seq, 1) - 0.5) * 16), dx: Math.round((rnd(f.seq, 2) - 0.5) * 6), dy: Math.round((rnd(f.seq, 3) - 0.5) * 4), wrong: false };
      // 上一張若有人按錯，標成放槍
      const src = seatDeckEl(f.by);
      if (!first) {
        sfx('flip');
        busy = busy.then(() => fly(src, $('#pile'), { img: sp(f.sp).img, flip: true, dur: 460, rot: card.rot }));
      }
      busy = busy.then(() => { pile.push(card); if (pile.length > 6) pile.shift(); drawPile(); });
    }
    // 有人按鈴的結果
    if (f && f.resolved && f.result && resolvedSeq !== f.seq) {
      resolvedSeq = f.seq;
      const ok = f.result.correct;
      const who = nameOf(s, f.result.by);
      sfx(ok ? 'capture' : 'warning');
      busy = busy.then(async () => {
        drawPile({ good: ok, text: ok ? `${who} 收容！` : `${who} 放槍！` });
        if (!ok) {
          const top = pile[pile.length - 1]; if (top) top.wrong = true;
          if (f.result.by === me) $('#bell').classList.add('shake'), setTimeout(() => $('#bell').classList.remove('shake'), 560);
          return;
        }
        await new Promise((r) => setTimeout(r, 700));
        const topEl = $('#pile .pcard:last-of-type');
        const card = pile.pop();
        drawPile();
        if (card) await fly(topEl || $('#pile'), seatCapEl(f.result.by), { img: sp(card.sp).img, dur: 420 });
        if (f.result.by === me) { $('#myCaps').classList.remove('bump'); void $('#myCaps').offsetWidth; $('#myCaps').classList.add('bump'); }
      });
    }
    if (s.phase === 'ended') busy = busy.then(() => renderEnd(s));
    else $('#endOverlay').hidden = true;
  }

  // ---------- 操作 ----------
  function flip() {
    if (!state || state.phase !== 'playing' || state.turnId !== me) return;
    $('#myDeck').disabled = true;
    socket.emit('flip', {}, () => {});
  }
  function ring() {
    if (!state || !state.face || state.face.resolved || rangSeq === state.face.seq) return;
    rangSeq = state.face.seq;
    const b = $('#bell');
    b.disabled = true;
    b.classList.remove('hit'); void b.offsetWidth; b.classList.add('hit');
    setTimeout(() => b.classList.remove('hit'), 850);
    sfx('bell');
    socket.emit('ring', { seq: state.face.seq }, () => {});
  }
  $('#myDeck').onclick = flip;
  $('#bell').addEventListener('pointerdown', (e) => { e.preventDefault(); ring(); });
  $('#bell').addEventListener('keydown', (e) => { if (e.key === 'Enter') ring(); });
  document.addEventListener('keydown', (e) => {
    if ($('#table').hidden || !$('#rulesOverlay').hidden || e.target.matches('input')) return;
    if (e.code === 'Space') { e.preventDefault(); ring(); }
    if (e.key === 'f' || e.key === 'F') flip();
  });

  // ---------- 結束 ----------
  let endShownFor = '';
  function renderEnd(s) {
    const key = s.code + ':' + s.endReason + ':' + s.winners.join(',');
    const ov = $('#endOverlay');
    ov.hidden = false;
    const won = s.winners.includes(me);
    const rib = $('#endTitle');
    rib.textContent = won ? '🏆 勝利！' : (s.loserId === me ? '🚨 出局…' : '任務結束');
    rib.className = 'result-ribbon' + (won ? '' : ' lose');
    $('#endReason').textContent = s.endReason;
    const ol = $('#ranking');
    ol.innerHTML = '';
    const sorted = [...s.players].sort((a, b) => b.captures - a.captures || a.warnings - b.warnings);
    sorted.forEach((p, i) => {
      const li = el('li', s.winners.includes(p.id) ? 'win' : p.id === s.loserId ? 'lose' : '');
      li.style.animationDelay = 150 + i * 90 + 'ms';
      li.append(el('span', 'rk', s.winners.includes(p.id) ? '🏆' : String(i + 1)));
      li.append(cardEl(charOf(p.cat).img, ''));
      li.append(el('span', 'nm', esc(p.name) + (p.id === me ? '（你）' : '')));
      li.append(el('span', 'sc', `<span>🧺 ${p.captures}</span><span>🚨 ${p.warnings}</span>`));
      ol.append(li);
    });
    const host = s.hostId === me;
    $('#againBtn').hidden = !host;
    $('#againWait').textContent = host ? '' : '等房主開下一局…';
    if (endShownFor !== key) { endShownFor = key; if (won) sfx('win'); }
  }
  $('#againBtn').onclick = () => socket.emit('restart', {}, () => {});
  $('#homeBtn').onclick = leaveRoom;

  // ---------- 規則 ----------
  // 說明書：分頁、上一頁／下一頁、手機左右滑
  const mPages = [...document.querySelectorAll('.m-page')];
  const mTabs = [...document.querySelectorAll('.m-tabs [data-page]')];
  let mAt = 0;
  $('#mDots').innerHTML = mPages.map(() => '<i></i>').join('');
  function manualGo(i) {
    mAt = Math.max(0, Math.min(mPages.length - 1, i));
    mPages.forEach((p, k) => (p.hidden = k !== mAt));
    mTabs.forEach((t, k) => t.setAttribute('aria-selected', k === mAt));
    [...$('#mDots').children].forEach((d, k) => d.classList.toggle('on', k === mAt));
    $('#mPrev').disabled = mAt === 0;
    $('#mNext').disabled = mAt === mPages.length - 1;
    $('#mPages').scrollTop = 0;
    mTabs[mAt].scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  mTabs.forEach((t) => (t.onclick = () => manualGo(+t.dataset.page)));
  $('#mPrev').onclick = () => manualGo(mAt - 1);
  $('#mNext').onclick = () => manualGo(mAt + 1);
  let swipeX = null;
  $('#mPages').addEventListener('touchstart', (e) => { swipeX = e.touches[0].clientX; }, { passive: true });
  $('#mPages').addEventListener('touchend', (e) => {
    if (swipeX == null) return;
    const dx = e.changedTouches[0].clientX - swipeX; swipeX = null;
    if (Math.abs(dx) > 60) manualGo(mAt + (dx < 0 ? 1 : -1));
  });
  const openManual = () => { $('#rulesOverlay').hidden = false; manualGo(0); };
  document.querySelectorAll('[data-open-rules]').forEach((b) => (b.onclick = openManual));
  $('#rulesOverlay').addEventListener('click', (e) => { if (e.target.id === 'rulesOverlay' || e.target.closest('[data-close-rules]')) $('#rulesOverlay').hidden = true; });
  document.addEventListener('keydown', (e) => {
    if ($('#rulesOverlay').hidden) return;
    if (e.key === 'Escape') $('#rulesOverlay').hidden = true;
    if (e.key === 'ArrowRight') manualGo(mAt + 1);
    if (e.key === 'ArrowLeft') manualGo(mAt - 1);
  });

  // ---------- 伺服器事件 ----------
  socket.on('state', (s) => {
    if (s.phase !== 'playing' && s.phase !== 'ended') {
      resetTable(); endShownFor = '';
      show('lobby'); renderLobby(s); $('#endOverlay').hidden = true;
    } else {
      if (prev && prev.phase === 'lobby') resetTable();
      show('table'); renderTable(s);
    }
    prev = state = s;
  });
  socket.on('connect', () => {
    // 斷線重連：自動回到原本的房間與座位
    if (code && me) socket.emit('join', { playerId: me, code, name: prefName.v, cat: prefCat.v, rejoinOnly: true }, () => {});
  });
  setInterval(() => { if (state && state.lastCardDeadline) renderTimer(state); }, 200);

  // ---------- 啟動 ----------
  function setupHome() {
    $('#nameInput').value = prefName.v;
    buildPicker();
    const rc = (params.get('room') || '').toUpperCase();
    $('#joinBox').hidden = !rc;
    $('#createBox').hidden = !!rc;
    $('#joinLinkCode').textContent = rc;
    $('#signupTitle').textContent = rc ? '朋友邀請你加入' : '警察局報到處';
    homeMsg('');
  }
  refreshSoundBtn();
  fetch('/data/species.json').then((r) => r.json()).then((d) => {
    DATA = d;
    SP = new Map(d.species.map((s) => [s.id, s]));
    CH = new Map(d.characters.map((c) => [c.id, c]));
    for (const s of d.species) { const i = new Image(); i.src = s.img; } // 預先載入，翻牌不閃
    setupHome();
    show('home');
    const rc = (params.get('room') || '').toUpperCase();
    if (!rc || params.has('fresh')) return;
    // 重新整理或重開分頁：如果本來就在這個房間，自動回到座位
    let id = sessionStorage.eco_id;
    try { id = id || localStorage.getItem('eco_room_' + rc); } catch {}
    if (!id) return;
    me = sessionStorage.eco_id = id; code = rc;
    socket.emit('join', { playerId: id, code: rc, name: prefName.v, cat: prefCat.v, rejoinOnly: true }, (r) => { if (!r || !r.ok) code = null; });
  });
})();
