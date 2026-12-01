/* 外來種警察｜前端：只負責顯示伺服器狀態與送出操作，所有判定在伺服器 */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  let DATA = null, SP = new Map(), CH = new Map();
  let state = null, me = null, code = null, lastSeq = 0, rangSeq = -1, lastLogKey = '';
  const params = new URLSearchParams(location.search);

  // ---------- 玩家身分（斷線重連用） ----------
  // 每個分頁一個身分（sessionStorage，重新整理仍保留）；同一房間另存 localStorage，關掉分頁再開也能回到座位
  function newId() { return 'p' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  // ?fresh=1：同一台電腦開多個分頁測試時，強制當成新玩家
  if (params.has('fresh')) delete sessionStorage.eco_id;
  function getId(roomCode) {
    if (sessionStorage.eco_id) return sessionStorage.eco_id;
    let id = null;
    try { if (roomCode && !params.has('fresh')) id = localStorage.getItem('eco_room_' + roomCode); } catch {}
    return (sessionStorage.eco_id = id || newId());
  }
  function remember(roomCode) { try { localStorage.setItem('eco_room_' + roomCode, me); } catch {} }
  const prefs = { get name() { try { return localStorage.eco_name || ''; } catch { return ''; } }, set name(v) { try { localStorage.eco_name = v; } catch {} },
    get cat() { try { return localStorage.eco_cat || 'maodan'; } catch { return 'maodan'; } }, set cat(v) { try { localStorage.eco_cat = v; } catch {} } };

  const socket = io({ transports: ['websocket', 'polling'] });

  // ---------- 畫面切換 ----------
  function show(id) { for (const s of ['home', 'lobby', 'table']) $('#' + s).hidden = s !== id; }

  function cardImg(src, alt) { const i = new Image(); i.src = src; i.alt = alt || ''; i.decoding = 'async'; return i; }
  function slot(src, alt, cls = '') { const s = el('div', 'card-slot ' + cls); s.append(cardImg(src, alt)); return s; }
  const charOf = (id) => CH.get(id) || DATA.characters[0];

  // ---------- 首頁 ----------
  let pickedCat = 'maodan';
  function buildPicker() {
    const box = $('#catPicker');
    box.innerHTML = '';
    pickedCat = CH.has(prefs.cat) ? prefs.cat : 'maodan';
    for (const c of DATA.characters) {
      const b = el('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', c.id === pickedCat);
      b.title = c.name;
      b.append(slot(c.img, c.name), el('small', '', esc(c.name)));
      b.onclick = () => { pickedCat = c.id; prefs.cat = c.id; for (const x of box.children) x.setAttribute('aria-checked', x === b); };
      box.append(b);
    }
  }
  function homeMsg(t, ok) { const m = $('#homeMsg'); m.textContent = t || ''; m.className = 'msg' + (ok ? ' ok' : ''); }
  function nickname() { const n = $('#nameInput').value.trim() || '菜鳥警察'; prefs.name = n; return n; }

  function enterRoom(ev, roomCode) {
    const id = getId(roomCode);
    me = id;
    socket.emit(ev, { playerId: id, code: roomCode, name: nickname(), cat: pickedCat }, (r) => {
      if (!r || !r.ok) return homeMsg(r ? r.error : '連線失敗，請重試');
      code = r.code;
      remember(code);
      const u = new URL(location.href);
      u.search = '?room=' + code;
      history.replaceState(null, '', u);
    });
  }
  $('#createBtn').onclick = () => enterRoom('create');
  $('#joinBtn').onclick = () => { const c = $('#codeInput').value.trim().toUpperCase(); if (c.length !== 6) return homeMsg('請輸入 6 位房號'); enterRoom('join', c); };
  $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#joinBtn').click(); });
  $('#joinLinkBtn').onclick = () => enterRoom('join', params.get('room').toUpperCase());

  // ---------- 大廳 ----------
  $('#copyBtn').onclick = async () => {
    const link = $('#inviteLink').value;
    try { await navigator.clipboard.writeText(link); flashLobby('已複製邀請連結，貼給朋友就能加入！', true); }
    catch { $('#inviteLink').select(); flashLobby('請手動複製上面的連結', true); }
  };
  function flashLobby(t, ok) { const m = $('#lobbyMsg'); m.textContent = t; m.className = 'msg' + (ok ? ' ok' : ''); }
  $('#startBtn').onclick = () => socket.emit('start', {}, (r) => r && !r.ok && flashLobby(r.error));
  $('#leaveBtn').onclick = leaveRoom;
  function leaveRoom() {
    socket.emit('leave', {}, () => {});
    try { localStorage.removeItem('eco_room_' + code); } catch {}
    code = null; state = null;
    $('#endOverlay').hidden = true;
    history.replaceState(null, '', location.pathname);
    params.delete('room');
    setupHome();
    show('home');
  }

  function renderLobby(s) {
    $('#lobbyCode').textContent = s.code;
    $('#inviteLink').value = location.origin + '/?room=' + s.code;
    $('#lobbyCount').textContent = `${s.players.length}/8`;
    const box = $('#lobbyPlayers');
    box.innerHTML = '';
    for (const p of s.players) {
      const d = el('div', 'lobby-player' + (p.online ? '' : ' off'));
      d.append(slot(charOf(p.cat).img, charOf(p.cat).name));
      d.append(el('b', '', esc(p.name) + (p.id === s.hostId ? '<span class="tag">房主</span>' : '') + (p.id === me ? '<span class="tag">你</span>' : '')));
      box.append(d);
    }
    const host = s.hostId === me;
    const online = s.players.filter((p) => p.online).length;
    $('#startBtn').hidden = !host;
    $('#startBtn').disabled = online < 2;
    $('#lobbyWait').textContent = host ? (online < 2 ? '至少要 2 人才能開始，把連結傳給朋友吧！' : '') : '等房主按開始…';
  }

  // ---------- 桌面 ----------
  const sp = (id) => SP.get(id);
  function renderTable(s) {
    const meP = s.players.find((p) => p.id === me);
    const myTurn = s.phase === 'playing' && s.turnId === me;
    const turnP = s.players.find((p) => p.id === s.turnId);

    // 狀態列
    const st = $('#status');
    st.className = 'status';
    if (s.phase === 'playing') {
      if (s.turn === -1) {
        const left = Math.max(0, Math.ceil((s.lastCardDeadline - Date.now()) / 1000));
        st.textContent = s.lastCardDeadline ? `最後一張！${left} 秒內搶鈴` : '最後一張已處理';
        st.classList.add('last');
      } else if (myTurn) { st.textContent = '輪到你翻牌！（點牌堆或按 F）'; st.classList.add('mine'); }
      else st.textContent = `輪到 ${turnP ? turnP.name : '…'} 翻牌`;
    } else st.textContent = s.endReason || '';

    // 其他玩家
    const opp = $('#opponents');
    opp.innerHTML = '';
    for (const p of s.players) {
      const d = el('div', 'opp' + (p.id === s.turnId ? ' turn' : '') + (p.online ? '' : ' off') + (p.id === me ? ' me' : ''));
      d.append(slot(charOf(p.cat).img, ''));
      d.append(el('div', '', `<b>${esc(p.name)}${p.id === me ? '（你）' : ''}${p.online ? '' : ' · 斷線'}</b><small>🃏${p.hand}　🧺${p.captures}/13　🚨${p.warnings}/3</small>`));
      opp.append(d);
    }

    // 中央卡
    const face = $('#faceSlot');
    if (s.face) {
      const isNew = s.face.seq !== lastSeq;
      if (isNew || !face.querySelector('img')) {
        face.innerHTML = '';
        const info = sp(s.face.sp);
        face.append(cardImg(info.img, `${info.name}（${info.native ? '原生種' : '外來種'}）`));
        if (isNew) { face.classList.remove('flip'); void face.offsetWidth; face.classList.add('flip'); }
      }
      face.querySelector('.stamp')?.remove();
      if (s.face.resolved && s.face.result) {
        const who = s.players.find((p) => p.id === s.face.result.by);
        const ok = s.face.result.correct;
        face.append(el('div', 'stamp ' + (ok ? 'good' : 'bad'), ok ? `${esc(who?.name || '')} 收容！` : `${esc(who?.name || '')} 放槍！`));
      }
      if (isNew) { lastSeq = s.face.seq; rangSeq = -1; }
    } else {
      face.innerHTML = '<div class="slot-empty">' + (s.phase === 'playing' ? '等待翻牌' : '—') + '</div>';
    }
    $('#remaining').textContent = s.remaining;
    $('#discardCount').textContent = s.discard;

    // 警鈴
    const canRing = s.phase === 'playing' && s.face && !s.face.resolved && rangSeq !== s.face.seq;
    $('#bellBtn').disabled = !canRing;

    // 我
    if (meP) {
      $('#myCaptures').textContent = meP.captures;
      $('#myWarnings').textContent = '●'.repeat(meP.warnings) + '○'.repeat(Math.max(0, 3 - meP.warnings));
      const c = charOf(meP.cat);
      const cs = $('#myCharSlot');
      if (cs.dataset.cat !== c.id) { cs.innerHTML = ''; cs.append(cardImg(c.img, c.name)); cs.dataset.cat = c.id; }
      $('#myName').textContent = meP.name;
      $('#myCatName').textContent = c.name;
      $('#myHand').textContent = meP.hand;
      const cap = $('#capSlot');
      if (meP.lastCapture) {
        if (cap.dataset.sp !== meP.lastCapture) { cap.innerHTML = ''; cap.append(cardImg(sp(meP.lastCapture).img, '')); cap.dataset.sp = meP.lastCapture; cap.classList.remove('empty'); }
      } else { cap.innerHTML = ''; cap.dataset.sp = ''; cap.classList.add('empty'); }
    }
    const deck = $('#deckBtn');
    deck.disabled = !myTurn;
    deck.classList.toggle('ready', myTurn);
    $('#deckHint').textContent = myTurn ? '點我翻牌！' : (meP && meP.hand === 0 ? '你的牌翻完了' : '等待輪到你');

    // 公告 → 提示
    const top = s.log[0];
    const key = top ? top.t + top.text : '';
    if (key && key !== lastLogKey) { if (lastLogKey) toast(top.text); lastLogKey = key; if (top.kind === 'capture' || top.kind === 'warning') sfx(top.kind); }

    // 結束
    if (s.phase === 'ended') renderEnd(s); else $('#endOverlay').hidden = true;
  }

  let toastTimer = 0;
  function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => e.classList.remove('show'), 2200); }

  function flip() {
    if (!state || state.phase !== 'playing' || state.turnId !== me) return;
    $('#deckBtn').disabled = true;
    socket.emit('flip', {}, (r) => { if (r && !r.ok) toast(r.error); });
  }
  function ring() {
    if (!state || !state.face || state.face.resolved || rangSeq === state.face.seq) return;
    rangSeq = state.face.seq;
    $('#bellBtn').disabled = true;
    $('#bellBtn').classList.add('hit');
    setTimeout(() => $('#bellBtn').classList.remove('hit'), 120);
    sfx('bell');
    socket.emit('ring', { seq: state.face.seq }, (r) => { if (r && !r.ok && (r.late || r.stale)) toast(r.error); });
  }
  $('#deckBtn').onclick = flip;
  $('#bellBtn').addEventListener('pointerdown', (e) => { e.preventDefault(); ring(); });
  $('#bellBtn').addEventListener('keydown', (e) => { if (e.key === 'Enter') ring(); });
  document.addEventListener('keydown', (e) => {
    if ($('#table').hidden || e.target.matches('input')) return;
    if (e.code === 'Space') { e.preventDefault(); ring(); }
    if (e.key === 'f' || e.key === 'F') flip();
  });

  // ---------- 結束 ----------
  function renderEnd(s) {
    const ov = $('#endOverlay');
    ov.hidden = false;
    const won = s.winners.includes(me);
    $('#endTitle').textContent = won ? '🏆 你獲勝了！' : (s.loserId === me ? '🚨 放槍出局…' : '任務完成！');
    $('#endReason').textContent = s.endReason;
    const ol = $('#ranking');
    ol.innerHTML = '';
    const sorted = [...s.players].sort((a, b) => b.captures - a.captures || a.warnings - b.warnings);
    for (const p of sorted) {
      const li = el('li', s.winners.includes(p.id) ? 'win' : p.id === s.loserId ? 'lose' : '');
      li.append(slot(charOf(p.cat).img, ''));
      li.append(el('span', '', esc(p.name) + (p.id === me ? '（你）' : '') + (s.winners.includes(p.id) ? ' 🏆' : '')));
      li.append(el('span', 'sc', `收容 ${p.captures}　警告 ${p.warnings}`));
      ol.append(li);
    }
    const host = s.hostId === me;
    $('#againBtn').hidden = !host;
    $('#againWait').textContent = host ? '' : '等房主按「再來一局」…';
  }
  $('#againBtn').onclick = () => socket.emit('restart', {}, (r) => r && !r.ok && toast(r.error));
  $('#homeBtn').onclick = leaveRoom;

  // ---------- 規則 ----------
  document.querySelectorAll('[data-open-rules]').forEach((b) => (b.onclick = () => ($('#rulesOverlay').hidden = false)));
  $('#rulesOverlay').addEventListener('click', (e) => { if (e.target.id === 'rulesOverlay' || e.target.matches('[data-close-rules]')) $('#rulesOverlay').hidden = true; });

  // ---------- 音效（WebAudio，不需音檔） ----------
  let ac = null;
  function sfx(kind) {
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      const t = ac.currentTime;
      const tone = (f, d, type = 'sine', v = 0.18, at = 0) => {
        const o = ac.createOscillator(), g = ac.createGain();
        o.type = type; o.frequency.value = f; g.gain.setValueAtTime(v, t + at); g.gain.exponentialRampToValueAtTime(0.001, t + at + d);
        o.connect(g).connect(ac.destination); o.start(t + at); o.stop(t + at + d);
      };
      if (kind === 'bell') { tone(1320, 0.5, 'triangle', 0.2); tone(1980, 0.35, 'sine', 0.08); }
      if (kind === 'capture') { tone(660, 0.12, 'square', 0.08); tone(990, 0.2, 'square', 0.08, 0.1); }
      if (kind === 'warning') { tone(220, 0.35, 'sawtooth', 0.1); }
    } catch {}
  }

  // ---------- 伺服器事件 ----------
  socket.on('state', (s) => {
    state = s;
    if (s.phase === 'lobby') { show('lobby'); renderLobby(s); $('#endOverlay').hidden = true; }
    else { show('table'); renderTable(s); }
  });
  socket.on('connect', () => {
    // 斷線重連：自動回到原本的房間與座位
    if (code && me) socket.emit('join', { playerId: me, code, name: prefs.name, cat: prefs.cat, rejoinOnly: true }, (r) => { if (r && !r.ok) toast('房間已結束，請回首頁重新建立'); });
  });
  setInterval(() => { if (state && state.phase === 'playing' && state.turn === -1) renderTable(state); }, 500);

  // ---------- 啟動 ----------
  function setupHome() {
    $('#nameInput').value = prefs.name;
    buildPicker();
    const rc = (params.get('room') || '').toUpperCase();
    $('#joinBox').hidden = !rc;
    $('#joinLinkCode').textContent = rc;
    $('#signupTitle').textContent = rc ? `朋友邀請你加入房間 ${rc}` : '準備開始執勤！';
    homeMsg('');
  }

  fetch('/data/species.json').then((r) => r.json()).then((d) => {
    DATA = d;
    SP = new Map(d.species.map((s) => [s.id, s]));
    CH = new Map(d.characters.map((c) => [c.id, c]));
    // 預先載入卡圖，翻牌時不會閃
    for (const s of d.species) cardImg(s.img);
    setupHome();
    show('home');
    // 重新整理時，如果這個分頁本來就在房間裡，自動回去
    const rc = (params.get('room') || '').toUpperCase();
    if (params.has('fresh')) {
      // 測試用：不自動回到任何座位
    } else if (rc && sessionStorage.eco_id) {
      me = sessionStorage.eco_id; code = rc;
      socket.emit('join', { playerId: me, code: rc, name: prefs.name, cat: prefs.cat, rejoinOnly: true }, (r) => {
        if (!r || !r.ok) { code = null; }
      });
    } else if (rc) {
      try { const id = localStorage.getItem('eco_room_' + rc); if (id) { me = sessionStorage.eco_id = id; code = rc; socket.emit('join', { playerId: id, code: rc, name: prefs.name, cat: prefs.cat, rejoinOnly: true }, (r) => { if (!r || !r.ok) code = null; }); } } catch {}
    }
  });
})();
