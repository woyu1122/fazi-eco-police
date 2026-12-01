'use strict';
// 真正開一台伺服器，用多個 Socket.IO 客戶端（模擬不同裝置）測試同步與搶鈴
const test = require('node:test');
const assert = require('node:assert');
const { io: connect } = require('socket.io-client');
const { createServer } = require('../src/server');
const DATA = require('../data/species.json');

const NATIVE = new Set(DATA.species.filter((s) => s.native).map((s) => s.id));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(url, playerId) {
  const s = connect(url, { transports: ['websocket'], forceNew: true });
  s.state = null;
  s.on('state', (st) => (s.state = st));
  s.call = (ev, msg = {}) => new Promise((res) => s.emit(ev, { playerId, ...msg }, res));
  s.pid = playerId;
  return s;
}

test('多人連線：建房、加入、同步翻牌、同時搶鈴只有一人得分、斷線重連', async () => {
  const { server, rooms, io } = createServer();
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const A = client(url, 'playerA_123');
  const B = client(url, 'playerB_123');
  const C = client(url, 'playerC_123');
  try {
    const made = await A.call('create', { name: '阿明', cat: 'cat-black' });
    assert.ok(made.ok);
    assert.ok((await B.call('join', { code: made.code, name: '小華', cat: 'cat-orange' })).ok);
    assert.ok((await C.call('join', { code: made.code, name: '小美', cat: 'maodan' })).ok);
    assert.strictEqual((await B.call('start')).ok, false, '非房主不能開始');
    assert.ok((await A.call('start')).ok);
    await wait(80);
    for (const s of [A, B, C]) assert.strictEqual(s.state.phase, 'playing');

    // 輪流翻到第一張外來種，每次翻牌三個客戶端看到同一張
    const byId = { [A.pid]: A, [B.pid]: B, [C.pid]: C };
    let guard = 0;
    for (;;) {
      const turnId = A.state.turnId;
      assert.ok((await byId[turnId].call('flip')).ok);
      await wait(620);
      const faces = [A, B, C].map((s) => `${s.state.face.sp}#${s.state.face.seq}`);
      assert.strictEqual(new Set(faces).size, 1, '大家看到同一張卡');
      if (!NATIVE.has(A.state.face.sp)) break;
      assert.ok(++guard < 60);
    }
    // 三人「同時」按鈴
    const seq = A.state.face.seq;
    const results = await Promise.all([A, B, C].map((s) => s.call('ring', { seq })));
    assert.strictEqual(results.filter((r) => r.ok).length, 1, '同一張卡只有一位有效按鈴者');
    await wait(80);
    const caps = A.state.players.map((p) => p.captures);
    assert.strictEqual(caps.reduce((a, b) => a + b, 0), 1);
    assert.deepStrictEqual(B.state.players.map((p) => p.captures), caps, '分數同步');

    // B 斷線再用同一個 playerId 連回來，座位與分數保留
    const before = A.state.players.find((p) => p.id === B.pid);
    B.disconnect();
    await wait(150);
    assert.strictEqual(A.state.players.find((p) => p.id === B.pid).online, false);
    const B2 = client(url, B.pid);
    const back = await B2.call('join', { code: made.code, name: '小華', cat: 'cat-orange' });
    assert.ok(back.ok && back.rejoined);
    await wait(80);
    const after = B2.state.players.find((p) => p.id === B.pid);
    assert.strictEqual(after.online, true);
    assert.strictEqual(after.captures, before.captures);
    assert.strictEqual(after.hand, before.hand);
    B2.disconnect();

    // 不存在的房間
    const bad = await C.call('join', { code: 'ZZZZZZ' });
    assert.strictEqual(bad.ok, false);
    assert.ok(rooms.size >= 1);
  } finally {
    for (const s of [A, B, C]) s.disconnect();
    io.close();
    await new Promise((r) => server.close(() => r()));
  }
});
