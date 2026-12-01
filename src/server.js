'use strict';
/**
 * 外來種警察｜多人連線伺服器（Express + Socket.IO）
 * 所有判定（翻牌、搶鈴先後、收容、警告、勝負）都在伺服器上做，
 * 前端只送「我要翻牌 / 我按鈴」，再把伺服器廣播的狀態畫出來。
 */
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { Room } = require('./game');

const DATA = require('../data/species.json');
const PUBLIC = path.join(__dirname, '..', 'public');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_IDLE_MS = 30 * 60 * 1000;

function createServer() {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });
  const rooms = new Map();        // code -> Room
  const lastActive = new Map();   // code -> ms

  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true, rooms: rooms.size }));
  app.get('/data/species.json', (_req, res) => res.json(DATA));
  // 卡牌 QR / 分享用短網址：/s/<物種id> → 圖鑑該物種
  app.get('/s/:id', (req, res) => res.redirect(302, '/guide.html#' + encodeURIComponent(req.params.id)));
  // 卡圖快取一週；HTML/JS/CSS 每次確認是否有新版（更新網站後玩家立刻拿到新程式）
  app.use(express.static(PUBLIC, {
    extensions: ['html'],
    setHeaders(res, file) {
      res.setHeader('Cache-Control', /\.(webp|png|jpg|svg)$/i.test(file) ? 'public, max-age=604800' : 'no-cache');
    },
  }));

  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      if (!rooms.has(c)) return c;
    }
  }

  const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12) || '菜鳥警察';
  const cleanCat = (s) => (DATA.characters.some((c) => c.id === s) ? s : DATA.characters[0].id);
  const cleanId = (s) => (typeof s === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(s) ? s : null);

  function broadcast(room) {
    lastActive.set(room.code, Date.now());
    io.to(room.code).emit('state', room.view());
  }

  function onlineSockets(code, playerId) {
    const set = io.sockets.adapter.rooms.get(code);
    if (!set) return 0;
    let n = 0;
    for (const sid of set) if (io.sockets.sockets.get(sid)?.data.playerId === playerId) n++;
    return n;
  }

  io.on('connection', (socket) => {
    const reply = (cb, payload) => typeof cb === 'function' && cb(payload);

    function enter(room, playerId, name, cat, cb) {
      const r = room.join(playerId, name, cat);
      if (!r.ok) return reply(cb, r);
      if (socket.data.code && socket.data.code !== room.code) socket.leave(socket.data.code);
      socket.data.code = room.code;
      socket.data.playerId = playerId;
      socket.join(room.code);
      reply(cb, { ok: true, code: room.code, you: playerId, rejoined: !!r.rejoined });
      broadcast(room);
    }

    socket.on('create', (msg = {}, cb) => {
      const playerId = cleanId(msg.playerId);
      if (!playerId) return reply(cb, { ok: false, error: '缺少玩家識別碼' });
      const room = new Room(newCode(), DATA);
      rooms.set(room.code, room);
      enter(room, playerId, cleanName(msg.name), cleanCat(msg.cat), cb);
    });

    socket.on('join', (msg = {}, cb) => {
      const playerId = cleanId(msg.playerId);
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!playerId) return reply(cb, { ok: false, error: '缺少玩家識別碼' });
      if (!room) return reply(cb, { ok: false, error: `找不到房間 ${code}，可能已經結束` });
      // 自動重連只回到原座位，不會在使用者沒按「加入」時把他塞進房間
      if (msg.rejoinOnly && !room.player(playerId)) return reply(cb, { ok: false, error: 'not-member' });
      enter(room, playerId, msg.name ? cleanName(msg.name) : '', msg.cat ? cleanCat(msg.cat) : '', cb);
    });

    // 其餘操作都作用在目前所在的房間
    const act = (fn) => (msg = {}, cb) => {
      const room = rooms.get(socket.data.code);
      if (!room || !socket.data.playerId) return reply(cb, { ok: false, error: '你不在房間裡' });
      const r = fn(room, socket.data.playerId, msg) || { ok: true };
      reply(cb, r);
      if (r.ok) broadcast(room);
    };

    socket.on('profile', act((room, id, m) => room.setProfile(id, cleanName(m.name), cleanCat(m.cat))));
    socket.on('start', act((room, id) => room.start(id)));
    socket.on('flip', act((room, id) => room.flip(id)));
    socket.on('ring', act((room, id, m) => room.ring(id, Number.isInteger(m.seq) ? m.seq : -1)));
    socket.on('restart', act((room, id) => room.restart(id)));
    socket.on('leave', act((room, id) => {
      room.leave(id);
      socket.leave(room.code);
      socket.data.code = null;
      return { ok: true };
    }));

    socket.on('disconnect', () => {
      const { code, playerId } = socket.data;
      const room = code && rooms.get(code);
      if (!room || !playerId) return;
      // 同一位玩家可能開了兩個分頁；全部斷線才算離線
      if (onlineSockets(code, playerId) === 0) {
        room.setOnline(playerId, false);
        broadcast(room);
      }
    });
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (room.tick(now)) broadcast(room);
      const anyone = room.players.some((p) => p.online);
      if (!anyone && now - (lastActive.get(code) || 0) > ROOM_IDLE_MS) {
        rooms.delete(code);
        lastActive.delete(code);
      }
    }
  }, 250);
  timer.unref();

  return { app, server, io, rooms };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createServer();
  server.listen(port, () => console.log(`外來種警察 server ready on http://localhost:${port}`));
}

module.exports = { createServer };
