'use strict';
/**
 * 外來種警察｜遊戲規則引擎（純邏輯，不碰網路，方便測試）
 *
 * 規則（依專案交接文件，已確認版本）：
 *  - 2～8 人；20 種物種 × 4 張 = 80 張，洗牌後輪流發給玩家（無法整除時，
 *    座位靠前的玩家多 1 張；不遺失、不複製卡牌）。
 *  - 輪到的人直接翻自己牌堆最上面一張；上一張若沒人按鈴，自動進棄牌區（不用按跳過）。
 *  - 同一時間只有一張有效公開卡。任何人都可搶鈴，伺服器以「收到的先後」判定，
 *    同一張卡只會有一位有效按鈴者。按鈴時要附上卡牌序號，按到舊卡的鈴會被忽略。
 *  - 外來種：最先按鈴者收容該卡（+1 張收容）。原生種：最先按鈴者得到 1 張放槍警告。
 *  - 先收容 13 張 → 立即獲勝；累積 3 張警告 → 該玩家落敗，其他人獲勝。
 *  - 所有手牌翻完：最後一張仍可搶鈴，搶完或倒數結束後，收容最多者獲勝，平手並列。
 */

const WIN_CAPTURES = 13;
const LOSE_WARNINGS = 3;
const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const MIN_FLIP_GAP_MS = 600;      // 防止連點重複翻牌，也給其他人反應時間
const LAST_CARD_MS = 5000;        // 最後一張翻開後，等待搶鈴的時間
const OFFLINE_SKIP_MS = 4000;     // 輪到斷線玩家時，幾秒後自動跳過他

function shuffle(arr, rand = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

class Room {
  constructor(code, data, opts = {}) {
    this.code = code;
    this.species = new Map(data.species.map((s) => [s.id, s]));
    this.speciesList = data.species;
    this.copies = data.copiesPerSpecies || 4;
    this.rand = opts.rand || Math.random;
    this.players = [];
    this.hostId = null;
    this.reset();
  }

  reset() {
    this.phase = 'lobby';
    this.turn = 0;
    this.face = null;          // { uid, sp, seq, by, resolved, result }
    this.seq = 0;
    this.discard = [];
    this.lastFlipAt = 0;
    this.lastCardAt = 0;
    this.turnSince = 0;
    this.winners = [];
    this.loserId = null;
    this.endReason = '';
    this.log = [];
    for (const p of this.players) {
      p.hand = [];
      p.captures = [];
      p.warnings = 0;
    }
  }

  say(text, kind = 'info') {
    this.log.unshift({ t: Date.now(), text, kind });
    this.log.length = Math.min(this.log.length, 30);
  }

  player(id) {
    return this.players.find((p) => p.id === id);
  }

  // ------------------------------------------------------------ 房間
  join(id, name, cat, now = Date.now()) {
    const existing = this.player(id);
    if (existing) {
      existing.online = true;
      existing.offlineSince = 0;
      if (name) existing.name = name;
      if (cat && this.phase === 'lobby') existing.cat = cat;
      if (!this.hostId || !this.player(this.hostId)?.online) this.hostId = id;
      return { ok: true, rejoined: true };
    }
    if (this.phase !== 'lobby') return { ok: false, error: '遊戲已經開始，請等下一局' };
    if (this.players.length >= MAX_PLAYERS) return { ok: false, error: '房間已滿（最多 8 人）' };
    this.players.push({ id, name, cat, hand: [], captures: [], warnings: 0, online: true, offlineSince: 0, joinedAt: now });
    if (!this.hostId) this.hostId = id;
    this.say(`${name} 加入了警察局`);
    return { ok: true };
  }

  setOnline(id, online, now = Date.now()) {
    const p = this.player(id);
    if (!p) return;
    p.online = online;
    p.offlineSince = online ? 0 : now;
    if (!online && this.hostId === id) {
      const next = this.players.find((q) => q.online);
      if (next) {
        this.hostId = next.id;
        this.say(`房主改由 ${next.name} 擔任`);
      }
    }
    if (!online && this.phase === 'lobby') {
      // 大廳斷線：保留位置一段時間，由 tick() 清掉
    }
  }

  leave(id) {
    const p = this.player(id);
    if (!p) return;
    if (this.phase === 'lobby') {
      this.players = this.players.filter((q) => q.id !== id);
      this.say(`${p.name} 離開了`);
    } else {
      this.setOnline(id, false);
    }
    if (this.hostId === id) this.hostId = this.players.find((q) => q.online)?.id || this.players[0]?.id || null;
  }

  setProfile(id, name, cat) {
    const p = this.player(id);
    if (!p || this.phase !== 'lobby') return { ok: false, error: '只能在開局前修改' };
    if (name) p.name = name;
    if (cat) p.cat = cat;
    return { ok: true };
  }

  // ------------------------------------------------------------ 遊戲
  start(byId, now = Date.now()) {
    if (byId !== this.hostId) return { ok: false, error: '只有房主可以開始' };
    if (this.phase === 'playing') return { ok: false, error: '遊戲進行中' };
    const seated = this.players.filter((p) => p.online);
    if (seated.length < MIN_PLAYERS) return { ok: false, error: '至少需要 2 位在線玩家' };
    // 開局時把不在線的玩家移出
    this.players = seated;
    this.reset();
    const deck = [];
    let uid = 0;
    for (const s of this.speciesList) for (let k = 0; k < this.copies; k++) deck.push({ uid: uid++, sp: s.id });
    shuffle(deck, this.rand);
    deck.forEach((c, i) => this.players[i % this.players.length].hand.push(c));
    this.phase = 'playing';
    this.turn = 0;
    this.turnSince = now;
    this.say(`遊戲開始！共 ${deck.length} 張卡，由 ${this.players[0].name} 先翻牌`, 'start');
    return { ok: true };
  }

  totalHand() {
    return this.players.reduce((n, p) => n + p.hand.length, 0);
  }

  nextTurnFrom(i) {
    const n = this.players.length;
    for (let k = 1; k <= n; k++) {
      const j = (i + k) % n;
      if (this.players[j].hand.length > 0) return j;
    }
    return -1;
  }

  flip(byId, now = Date.now()) {
    if (this.phase !== 'playing') return { ok: false, error: '遊戲沒有在進行' };
    if (this.turn === -1) return { ok: false, error: '牌已經翻完了' };
    const p = this.players[this.turn];
    if (!p || p.id !== byId) return { ok: false, error: '還沒輪到你翻牌' };
    if (now - this.lastFlipAt < MIN_FLIP_GAP_MS) return { ok: false, error: '翻太快了，等一下下' };
    return this._doFlip(now);
  }

  _doFlip(now) {
    const p = this.players[this.turn];
    this._clearFace();
    const card = p.hand.shift();
    this.seq += 1;
    this.face = { uid: card.uid, sp: card.sp, seq: this.seq, by: p.id, resolved: false, result: null };
    this.lastFlipAt = now;
    const next = this.nextTurnFrom(this.turn);
    this.turn = next;
    this.turnSince = now;
    if (next === -1) this.lastCardAt = now;
    return { ok: true, seq: this.seq };
  }

  _clearFace() {
    if (!this.face) return;
    // 已被收容的卡已經在玩家收容區；其餘（沒人按、或原生種被誤按）進棄牌區
    if (!(this.face.resolved && this.face.result && this.face.result.correct)) this.discard.push({ uid: this.face.uid, sp: this.face.sp });
    this.face = null;
  }

  ring(byId, seq, now = Date.now()) {
    if (this.phase !== 'playing') return { ok: false, error: '遊戲沒有在進行' };
    const p = this.player(byId);
    if (!p) return { ok: false, error: '你不在這個房間' };
    const f = this.face;
    if (!f) return { ok: false, error: '目前沒有翻開的卡牌' };
    if (seq !== undefined && seq !== f.seq) return { ok: false, error: '這張卡已經換掉了', stale: true };
    if (f.resolved) return { ok: false, error: '慢了一步！已經有人按鈴', late: true };
    const sp = this.species.get(f.sp);
    f.resolved = true;
    if (!sp.native) {
      p.captures.push({ uid: f.uid, sp: f.sp });
      f.result = { by: p.id, correct: true };
      this.say(`🚨 ${p.name} 成功收容「${sp.name}」！（${p.captures.length}/${WIN_CAPTURES}）`, 'capture');
      if (p.captures.length >= WIN_CAPTURES) return this._end([p.id], null, `${p.name} 率先收容 ${WIN_CAPTURES} 張外來種！`);
    } else {
      p.warnings += 1;
      f.result = { by: p.id, correct: false };
      this.say(`⚠️ ${p.name} 放槍！「${sp.name}」是原生種（警告 ${p.warnings}/${LOSE_WARNINGS}）`, 'warning');
      if (p.warnings >= LOSE_WARNINGS) {
        const others = this.players.filter((q) => q.id !== p.id).map((q) => q.id);
        return this._end(others, p.id, `${p.name} 累積 ${LOSE_WARNINGS} 張放槍警告，其他警察獲勝！`);
      }
    }
    if (this.turn === -1) this._settle();
    return { ok: true, correct: f.result.correct };
  }

  _settle() {
    this._clearFace();
    const max = Math.max(...this.players.map((p) => p.captures.length));
    const winners = this.players.filter((p) => p.captures.length === max).map((p) => p.id);
    const names = winners.map((id) => this.player(id).name).join('、');
    return this._end(winners, null, `牌全部翻完！收容最多（${max} 張）：${names}`);
  }

  _end(winners, loserId, reason) {
    this.phase = 'ended';
    this.winners = winners;
    this.loserId = loserId;
    this.endReason = reason;
    this.say(`🏁 ${reason}`, 'end');
    return { ok: true, ended: true };
  }

  restart(byId) {
    if (byId !== this.hostId) return { ok: false, error: '只有房主可以重新開始' };
    this.players = this.players.filter((p) => p.online);
    this.reset();
    this.say('房主重新開了一局，等待開始');
    return { ok: true };
  }

  /** 定時呼叫：最後一張倒數結算、斷線玩家自動跳過、清掉大廳裡斷線太久的人。回傳是否有變化。 */
  tick(now = Date.now()) {
    let changed = false;
    if (this.phase === 'playing') {
      if (this.turn === -1 && this.face && !this.face.resolved && now - this.lastCardAt >= LAST_CARD_MS) {
        this._settle();
        return true;
      }
      if (this.turn >= 0) {
        const p = this.players[this.turn];
        if (p && !p.online && now - this.turnSince >= OFFLINE_SKIP_MS && now - this.lastFlipAt >= MIN_FLIP_GAP_MS) {
          // 斷線玩家：系統代翻，遊戲不會卡住
          this.say(`${p.name} 斷線中，系統代為翻牌`);
          this._doFlip(now);
          changed = true;
        }
      }
      if (this.players.every((q) => !q.online)) {
        // 全部斷線就停在原地，等人回來
      }
    } else if (this.phase === 'lobby') {
      const before = this.players.length;
      this.players = this.players.filter((p) => p.online || now - p.offlineSince < 60000);
      if (this.players.length !== before) {
        changed = true;
        if (!this.player(this.hostId)) this.hostId = this.players[0]?.id || null;
      }
    }
    return changed;
  }

  /** 傳給前端的狀態（不含任何人的手牌內容，避免作弊）。 */
  view() {
    return {
      code: this.code,
      phase: this.phase,
      hostId: this.hostId,
      turn: this.turn,
      turnId: this.turn >= 0 ? this.players[this.turn]?.id : null,
      face: this.face,
      seq: this.seq,
      discard: this.discard.length,
      lastDiscard: this.discard.length ? this.discard[this.discard.length - 1].sp : null,
      remaining: this.totalHand(),
      lastCardDeadline: this.turn === -1 && this.face && !this.face.resolved ? this.lastCardAt + LAST_CARD_MS : null,
      winners: this.winners,
      loserId: this.loserId,
      endReason: this.endReason,
      rules: { win: WIN_CAPTURES, lose: LOSE_WARNINGS },
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        cat: p.cat,
        online: p.online,
        hand: p.hand.length,
        captures: p.captures.length,
        lastCapture: p.captures.length ? p.captures[p.captures.length - 1].sp : null,
        warnings: p.warnings,
      })),
      log: this.log.slice(0, 8),
    };
  }
}

module.exports = { Room, shuffle, WIN_CAPTURES, LOSE_WARNINGS, MAX_PLAYERS, MIN_FLIP_GAP_MS, LAST_CARD_MS, OFFLINE_SKIP_MS };
