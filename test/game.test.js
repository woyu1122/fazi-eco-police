'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Room, MIN_FLIP_GAP_MS, LAST_CARD_MS, OFFLINE_SKIP_MS } = require('../src/game');
const DATA = require('../data/species.json');

const NATIVE = new Set(DATA.species.filter((s) => s.native).map((s) => s.id));
let clock = 1_000_000;
const tick = () => (clock += MIN_FLIP_GAP_MS + 1);

function seededRand(seed) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

function room(n = 2, seed = 7) {
  const r = new Room('TEST01', DATA, { rand: seededRand(seed) });
  for (let i = 0; i < n; i++) r.join('p' + i + '_xxxxxx', 'P' + i, 'maodan');
  assert.ok(r.start('p0_xxxxxx', tick()).ok);
  return r;
}
const cur = (r) => r.players[r.turn].id;
const flipUntil = (r, pred) => {
  for (let k = 0; k < 200 && r.phase === 'playing' && r.turn !== -1; k++) {
    assert.ok(r.flip(cur(r), tick()).ok);
    if (pred(r.face)) return true;
  }
  return false;
};

test('80 張牌全部發完、不重複，玩家張數最多差 1', () => {
  for (const n of [2, 3, 5, 7, 8]) {
    const r = room(n);
    const all = r.players.flatMap((p) => p.hand.map((c) => c.uid));
    assert.strictEqual(all.length, 80);
    assert.strictEqual(new Set(all).size, 80);
    const sizes = r.players.map((p) => p.hand.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `n=${n} sizes=${sizes}`);
  }
});

test('輪流連續翻牌，不用按跳過；沒人按鈴的上一張自動進棄牌區', () => {
  const r = room(3);
  const order = [];
  for (let i = 0; i < 6; i++) {
    order.push(r.turn);
    assert.ok(r.flip(cur(r), tick()).ok);
  }
  assert.deepStrictEqual(order, [0, 1, 2, 0, 1, 2]);
  assert.strictEqual(r.discard.length, 5);
  assert.strictEqual(r.totalHand() + r.discard.length + 1, 80);
});

test('不是你的回合不能翻；連點太快不會多翻', () => {
  const r = room(2);
  assert.strictEqual(r.flip('p1_xxxxxx', tick()).ok, false);
  const t = tick();
  assert.ok(r.flip('p0_xxxxxx', t).ok);
  // p1 立刻連點兩下：第一下太快被擋，之後正常
  assert.strictEqual(r.flip('p1_xxxxxx', t + 10).ok, false);
  assert.ok(r.flip('p1_xxxxxx', t + MIN_FLIP_GAP_MS + 5).ok);
  assert.strictEqual(r.seq, 2);
});

test('外來種：最先按鈴者收容，其他人慢一步不得分', () => {
  const r = room(3);
  assert.ok(flipUntil(r, (f) => !NATIVE.has(f.sp)));
  const seq = r.face.seq;
  const a = r.ring('p2_xxxxxx', seq);
  const b = r.ring('p0_xxxxxx', seq);
  const c = r.ring('p1_xxxxxx', seq);
  assert.ok(a.ok && a.correct);
  assert.strictEqual(b.ok, false);
  assert.strictEqual(c.ok, false);
  assert.deepStrictEqual(r.players.map((p) => p.captures.length), [0, 0, 1]);
  // 下一張翻開後，被收容的卡不會進棄牌區
  const d = r.discard.length;
  r.flip(cur(r), tick());
  assert.strictEqual(r.discard.length, d);
});

test('原生種：最先按鈴者拿 1 張警告，只罰一個人', () => {
  const r = room(2);
  assert.ok(flipUntil(r, (f) => NATIVE.has(f.sp)));
  const seq = r.face.seq;
  assert.ok(r.ring('p1_xxxxxx', seq).ok);
  assert.strictEqual(r.ring('p0_xxxxxx', seq).ok, false);
  assert.deepStrictEqual(r.players.map((p) => p.warnings), [0, 1]);
  const d = r.discard.length;
  r.flip(cur(r), tick());
  assert.strictEqual(r.discard.length, d + 1, '被誤按的原生種進棄牌區');
});

test('按到已經換掉的舊卡，不會算在新卡上', () => {
  const r = room(2);
  r.flip(cur(r), tick());
  const old = r.face.seq;
  r.flip(cur(r), tick());
  const res = r.ring('p0_xxxxxx', old);
  assert.strictEqual(res.ok, false);
  assert.ok(res.stale);
  assert.strictEqual(r.face.resolved, false);
});

test('累積 3 張警告立即落敗，其他人獲勝', () => {
  const r = room(3);
  for (let k = 0; k < 3; k++) {
    assert.ok(flipUntil(r, (f) => NATIVE.has(f.sp)));
    r.ring('p1_xxxxxx', r.face.seq);
  }
  assert.strictEqual(r.phase, 'ended');
  assert.strictEqual(r.loserId, 'p1_xxxxxx');
  assert.deepStrictEqual(r.winners.sort(), ['p0_xxxxxx', 'p2_xxxxxx']);
});

test('率先收容 13 張立即獲勝（可重複收同種）', () => {
  const r = room(2);
  while (r.phase === 'playing') {
    assert.ok(flipUntil(r, (f) => !NATIVE.has(f.sp)), '外來種應該足夠 13 張');
    r.ring('p0_xxxxxx', r.face.seq);
  }
  assert.strictEqual(r.players[0].captures.length, 13);
  assert.deepStrictEqual(r.winners, ['p0_xxxxxx']);
  assert.match(r.endReason, /13/);
});

test('牌翻完：最後一張還能搶；沒人搶就倒數結算，收容最多者獲勝、平手並列', () => {
  const r = room(2, 3);
  // 兩人輪流各收一半外來種，最後打平
  let who = 0;
  let guard = 0;
  while (r.turn !== -1) {
    assert.ok(++guard <= 80, 'loop guard');
    assert.ok(r.flip(cur(r), tick()).ok);
    // 各收到 6 張就停手（不讓任何人達到 13 張提早結束）
    if (!NATIVE.has(r.face.sp) && r.turn !== -1 && r.players[who].captures.length < 6) {
      r.ring(who ? 'p1_xxxxxx' : 'p0_xxxxxx', r.face.seq);
      who ^= 1;
    }
  }
  assert.strictEqual(r.phase, 'playing', '最後一張翻開後仍在等待搶鈴');
  assert.ok(r.view().lastCardDeadline);
  assert.strictEqual(r.tick(r.lastCardAt + LAST_CARD_MS - 1), false);
  assert.ok(r.tick(r.lastCardAt + LAST_CARD_MS));
  assert.strictEqual(r.phase, 'ended');
  const caps = r.players.map((p) => p.captures.length);
  const max = Math.max(...caps);
  assert.deepStrictEqual(r.winners, r.players.filter((p) => p.captures.length === max).map((p) => p.id));
  // 卡牌守恆
  assert.strictEqual(caps.reduce((a, b) => a + b, 0) + r.discard.length, 80);
});

test('最後一張被搶到也會立刻結算', () => {
  const r = room(2, 11);
  while (r.turn !== -1) r.flip(cur(r), tick());
  r.ring('p0_xxxxxx', r.face.seq);
  assert.strictEqual(r.phase, 'ended');
});

test('斷線玩家輪到時，系統代翻，遊戲不會卡住；重新連線回到原座位', () => {
  const r = room(3);
  r.setOnline('p1_xxxxxx', false, clock);
  r.flip('p0_xxxxxx', tick());
  assert.strictEqual(cur(r), 'p1_xxxxxx');
  assert.strictEqual(r.tick(r.turnSince + OFFLINE_SKIP_MS - 1), false);
  assert.ok(r.tick(r.turnSince + OFFLINE_SKIP_MS + MIN_FLIP_GAP_MS));
  assert.strictEqual(cur(r), 'p2_xxxxxx');
  const hand = r.player('p1_xxxxxx').hand.length;
  assert.ok(r.join('p1_xxxxxx', 'P1', 'maodan').rejoined);
  assert.strictEqual(r.player('p1_xxxxxx').hand.length, hand);
  assert.strictEqual(r.player('p1_xxxxxx').online, true);
});

test('房主斷線會移交；遊戲中新玩家不能加入；重新開始回到大廳並重置分數', () => {
  const r = room(2);
  r.setOnline('p0_xxxxxx', false);
  assert.strictEqual(r.hostId, 'p1_xxxxxx');
  assert.strictEqual(r.join('new_xxxxxx', 'N', 'maodan').ok, false);
  r.join('p0_xxxxxx', 'P0', 'maodan');
  assert.ok(r.restart('p1_xxxxxx').ok);
  assert.strictEqual(r.phase, 'lobby');
  assert.ok(r.players.every((p) => p.captures.length === 0 && p.warnings === 0 && p.hand.length === 0));
  assert.ok(r.start('p1_xxxxxx', tick()).ok);
});

test('前端狀態不包含任何人的手牌內容', () => {
  const r = room(2);
  const v = JSON.stringify(r.view());
  assert.ok(!v.includes('"uid":') || !/"hand":\[/.test(v));
  assert.strictEqual(typeof r.view().players[0].hand, 'number');
});
