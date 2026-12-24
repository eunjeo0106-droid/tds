const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.use(express.static('public'));
const server = http.createServer(app);
const io = new Server(server);

// ---- 설정 (게임 원본 값과 맞춤) ----
const MAX_PLAYERS = 4;
const START_CASH = { 1: 600, 2: 900, 3: 1200, 4: 1500 };
const ENEMY_HP_MULT = { 1: 1.0, 2: 1.6, 3: 2.2, 4: 2.8 };
const TOWER_COST = {
  scout: 200, sniper: 350, soldier: 350, demoman: 400, farm: 250, milbase: 450,
  crook: 600, pyro: 500, medic: 700, commander: 800, dj: 750, minigunner: 1600,
  ranger: 2800, accelerator: 3600, engineer: 2200, cowboy: 550, warden: 750, toxicgunner: 900,
};
const MAX_TOWERS = 30;
const MAP_W = 60; // 배치 가능 범위 (원본 맵에 맞게 조정)
const MAP_H = 60;

const rooms = {}; // roomId -> room

function makeRoom(id) {
  return { id, players: {}, order: [], started: false, towers: [], nextTowerId: 1, wave: 0, cash: {} };
}

function publicState(room) {
  return {
    started: room.started,
    wave: room.wave,
    hpMult: ENEMY_HP_MULT[room.order.length] || 1,
    players: room.order.map((sid) => ({ id: sid, name: room.players[sid].name, cash: room.cash[sid] })),
    towers: room.towers,
  };
}

function broadcast(room) {
  io.to(room.id).emit('state', publicState(room));
}

function leave(socket) {
  const id = socket.data.roomId;
  if (!id || !rooms[id]) return;
  const room = rooms[id];
  delete room.players[socket.id];
  room.order = room.order.filter((s) => s !== socket.id);
  // 해당 플레이어 타워 제거
  room.towers = room.towers.filter((t) => t.owner !== socket.id);
  socket.leave(id);
  socket.data.roomId = null;
  if (room.order.length === 0) delete rooms[id];
  else broadcast(room);
}

io.on('connection', (socket) => {
  // 방 입장
  socket.on('join', ({ roomId, name } = {}, cb = () => {}) => {
    if (typeof roomId !== 'string' || !roomId) return cb({ ok: false, msg: '방 이름이 올바르지 않습니다' });
    const room = (rooms[roomId] ??= makeRoom(roomId));
    if (room.started) return cb({ ok: false, msg: '이미 시작된 방입니다' });
    if (room.order.length >= MAX_PLAYERS) return cb({ ok: false, msg: '방이 가득 찼습니다' });

    room.players[socket.id] = { name: String(name || '사령관').slice(0, 12) };
    room.order.push(socket.id);
    socket.join(roomId);
    socket.data.roomId = roomId;
    broadcast(room);
    cb({ ok: true, you: socket.id, host: room.order[0] === socket.id });
  });

  // 게임 시작 (방장만). 인원수에 따른 시작 코인/체력 배수를 서버가 확정
  socket.on('start', (cb = () => {}) => {
    const room = rooms[socket.data.roomId];
    if (!room) return cb({ ok: false, msg: '방이 없습니다' });
    if (room.order[0] !== socket.id) return cb({ ok: false, msg: '방장만 시작할 수 있습니다' });
    if (room.started) return cb({ ok: false, msg: '이미 시작했습니다' });
    const n = room.order.length;
    room.started = true;
    room.wave = 0;
    room.order.forEach((sid) => (room.cash[sid] = START_CASH[n]));
    io.to(room.id).emit('started', { cash: START_CASH[n], hpMult: ENEMY_HP_MULT[n] });
    broadcast(room);
    cb({ ok: true });
  });

  // 타워 배치 요청: 서버가 비용, 위치, 한도를 검증
  socket.on('placeTower', ({ type, x, z } = {}, cb = () => {}) => {
    const room = rooms[socket.data.roomId];
    if (!room || !room.started) return cb({ ok: false, msg: '게임이 시작되지 않았습니다' });
    const cost = TOWER_COST[type];
    if (cost === undefined) return cb({ ok: false, msg: '알 수 없는 타워' });
    if (typeof x !== 'number' || typeof z !== 'number' || Math.abs(x) > MAP_W / 2 || Math.abs(z) > MAP_H / 2) {
      return cb({ ok: false, msg: '배치 범위를 벗어났습니다' });
    }
    if (room.towers.length >= MAX_TOWERS) return cb({ ok: false, msg: `전체 배치 한도(${MAX_TOWERS})를 초과했습니다` });
    if ((room.cash[socket.id] || 0) < cost) return cb({ ok: false, msg: '캐시가 부족합니다' });

    room.cash[socket.id] -= cost;
    const tower = { id: room.nextTowerId++, owner: socket.id, type, x, z, level: 0, spent: cost };
    room.towers.push(tower);
    broadcast(room);
    cb({ ok: true, id: tower.id });
  });

  // 타워 판매 (소유자만, 65% 환급)
  socket.on('sellTower', ({ id } = {}, cb = () => {}) => {
    const room = rooms[socket.data.roomId];
    if (!room) return cb({ ok: false });
    const t = room.towers.find((x) => x.id === id);
    if (!t || t.owner !== socket.id) return cb({ ok: false, msg: '소유한 타워가 아닙니다' });
    room.cash[socket.id] += Math.round(t.spent * 0.65);
    room.towers = room.towers.filter((x) => x !== t);
    broadcast(room);
    cb({ ok: true });
  });

  // 다음 웨이브 시작 (방장만). 웨이브 내용 생성은 클라이언트 시뮬레이션 기준
  socket.on('nextWave', (cb = () => {}) => {
    const room = rooms[socket.data.roomId];
    if (!room || !room.started) return cb({ ok: false });
    if (room.order[0] !== socket.id) return cb({ ok: false, msg: '방장만 웨이브를 시작할 수 있습니다' });
    room.wave++;
    io.to(room.id).emit('waveStart', { wave: room.wave });
    broadcast(room);
    cb({ ok: true, wave: room.wave });
  });

  socket.on('disconnect', () => leave(socket));
  socket.on('leave', () => leave(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`서버 실행 중: http://localhost:${PORT}`));
