const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const db = require('./db');  // ← PostgreSQL layer

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../client')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// ─── In-Memory State (real-time only) ───────────────────────────────
// Each room also carries `_dbId` (UUID from DB) and
// each player carries `_dbId` (UUID from DB) once resolved.
const rooms = {};

const DEFAULT_ROLES = [
  { id: 'king',   name: 'King',   emoji: '👑', basePoints: 10, type: 'fixed',   description: 'Sit back and earn royally.' },
  { id: 'queen',  name: 'Queen',  emoji: '👸', basePoints: 8,  type: 'fixed',   description: 'Second in command, still prestigious.' },
  { id: 'police', name: 'Police', emoji: '🚔', basePoints: 0,  type: 'dynamic', description: 'Catch the Thief for +15, fail for -5.' },
  { id: 'thief',  name: 'Thief',  emoji: '🥷', basePoints: 0,  type: 'dynamic', description: 'Avoid capture for +20, get caught for 0.' },
];
const CITIZEN_ROLE = { id: 'citizen', name: 'Citizen', emoji: '👤', basePoints: 5, type: 'fixed', description: 'Just a regular citizen.' };

// ─── Utilities ───────────────────────────────────────────────────────
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildRolePool(room) {
  const playerCount = room.players.length;
  const roles = [...DEFAULT_ROLES];
  roles.push(...(room.customRoles || []));
  while (roles.length < playerCount) roles.push({ ...CITIZEN_ROLE, id: `citizen_${roles.length}` });
  return roles.slice(0, playerCount);
}

function getPublicRoomState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      score: p.score,
      isConnected: p.isConnected,
      isHost: p.id === room.hostId,
      hasSubmitted: p.hasSubmitted,
      avatar: p.avatar,
    })),
    round: room.round,
    roundResults: room.roundResults || null,
    customRoles: room.customRoles || [],
    timerEndsAt: room.timerEndsAt || null,
    chat: room.chat || [],
    settings: room.settings,
  };
}

function computeRoundResults(room) {
  const policePlayer = room.players.find(p => p.role?.id === 'police');
  const thiefPlayer  = room.players.find(p => p.role?.id === 'thief');
  const guess = policePlayer?.guess;
  const caughtThief = !!(guess && thiefPlayer && guess === thiefPlayer.id);

  const roundPoints = {};
  const roleReveal = {};

  room.players.forEach(p => {
    let pts = 0;
    const role = p.role;
    roleReveal[p.id] = role;
    if (!role) return;

    if (role.type === 'fixed')       pts = role.basePoints;
    else if (role.id === 'police')   pts = caughtThief ? 15 : -5;
    else if (role.id === 'thief')    pts = caughtThief ? 0 : 20;
    else                             pts = role.basePoints || 0;

    roundPoints[p.id] = pts;
    p.score += pts;
    p.hasSubmitted = false;
  });

  return {
    roundPoints,
    roleReveal,
    policeGuessId: guess || null,
    thiefId: thiefPlayer?.id || null,
    caughtThief,
    policeId: policePlayer?.id || null,
  };
}

// ─── REST API ─────────────────────────────────────────────────────────

// Global leaderboard
app.get('/api/leaderboard', async (req, res) => {
  try {
    const rows = await db.getLeaderboard(parseInt(req.query.limit) || 20);
    res.json({ success: true, leaderboard: rows });
  } catch (err) {
    console.error('[API] leaderboard error:', err.message);
    res.status(500).json({ success: false, error: 'DB error' });
  }
});

// Room history (rounds played in a specific room)
app.get('/api/rooms/:code/history', async (req, res) => {
  try {
    const rows = await db.getRoomHistory(req.params.code.toUpperCase());
    res.json({ success: true, history: rows });
  } catch (err) {
    console.error('[API] room history error:', err.message);
    res.status(500).json({ success: false, error: 'DB error' });
  }
});

// ─── Socket Events ────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] Socket connected: ${socket.id}`);

  // CREATE ROOM
  socket.on('create_room', async ({ playerName, avatar }, cb) => {
    try {
      let code = generateRoomCode();
      while (rooms[code]) code = generateRoomCode();

      const settings = { revealTimer: 15, deductionTimer: 60 };

      // Persist player + room to DB
      const dbPlayer = await db.upsertPlayer(playerName || 'Host', avatar || '🎮');
      const dbRoom   = await db.createRoom(code, playerName || 'Host', settings);
      await db.addPlayerToRoom(dbRoom.id, dbPlayer.id);

      const player = {
        id: socket.id,
        _dbId: dbPlayer.id,   // ← DB UUID
        name: playerName || 'Host',
        avatar: avatar || '🎮',
        score: 0,
        role: null,
        guess: null,
        isConnected: true,
        hasSubmitted: false,
      };

      rooms[code] = {
        code,
        _dbId: dbRoom.id,     // ← DB UUID
        hostId: socket.id,
        phase: 'lobby',
        players: [player],
        round: 0,
        customRoles: [],
        chat: [],
        settings,
        roundResults: null,
        timerEndsAt: null,
      };

      socket.join(code);
      socket.roomCode = code;

      console.log(`[Room] Created: ${code} by ${playerName}`);
      cb({ success: true, code, playerId: socket.id });
      io.to(code).emit('room_update', getPublicRoomState(rooms[code]));
    } catch (err) {
      console.error('[create_room] error:', err.message);
      cb({ success: false, error: 'Server error creating room.' });
    }
  });

  // JOIN ROOM
  socket.on('join_room', async ({ code, playerName, avatar }, cb) => {
    try {
      const upperCode = code?.toUpperCase();
      const room = rooms[upperCode];

      if (!room) return cb({ success: false, error: 'Room not found.' });
      if (room.phase !== 'lobby') return cb({ success: false, error: 'Game already in progress.' });
      if (room.players.length >= 10) return cb({ success: false, error: 'Room is full (max 10 players).' });

      // Upsert player in DB
      const dbPlayer = await db.upsertPlayer(playerName || `Player ${room.players.length + 1}`, avatar || '😊');

      // Reconnecting?
      const existing = room.players.find(p => p.name === playerName);
      if (existing) {
        existing.id = socket.id;
        existing._dbId = dbPlayer.id;
        existing.isConnected = true;
        socket.join(upperCode);
        socket.roomCode = upperCode;
        cb({ success: true, code: upperCode, playerId: socket.id });
        io.to(upperCode).emit('room_update', getPublicRoomState(room));
        return;
      }

      // Link player to room in DB
      await db.addPlayerToRoom(room._dbId, dbPlayer.id);

      const player = {
        id: socket.id,
        _dbId: dbPlayer.id,
        name: playerName || `Player ${room.players.length + 1}`,
        avatar: avatar || '😊',
        score: 0,
        role: null,
        guess: null,
        isConnected: true,
        hasSubmitted: false,
      };

      room.players.push(player);
      socket.join(upperCode);
      socket.roomCode = upperCode;

      console.log(`[Room] ${playerName} joined ${upperCode}`);
      cb({ success: true, code: upperCode, playerId: socket.id });
      io.to(upperCode).emit('room_update', getPublicRoomState(room));

      const joinMsg = { type: 'system', text: `${player.name} joined the room!`, timestamp: Date.now() };
      io.to(upperCode).emit('chat_message', joinMsg);

      // Persist system message
      await db.saveChatMessage(room._dbId, { type: 'system', text: joinMsg.text }).catch(() => {});
    } catch (err) {
      console.error('[join_room] error:', err.message);
      cb({ success: false, error: 'Server error joining room.' });
    }
  });

  // UPDATE SETTINGS
  socket.on('update_settings', ({ settings }) => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.hostId) return;
    room.settings = { ...room.settings, ...settings };
    io.to(room.code).emit('room_update', getPublicRoomState(room));
  });

  // ADD CUSTOM ROLE
  socket.on('add_custom_role', ({ name, emoji, points }, cb) => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.hostId) return cb?.({ success: false });
    const role = {
      id: `custom_${uuidv4().slice(0, 8)}`,
      name,
      emoji: emoji || '🎭',
      basePoints: parseInt(points) || 5,
      type: 'fixed',
      description: `Custom role: ${name}`,
      isCustom: true,
    };
    room.customRoles.push(role);
    cb?.({ success: true });
    io.to(room.code).emit('room_update', getPublicRoomState(room));
  });

  // REMOVE CUSTOM ROLE
  socket.on('remove_custom_role', ({ roleId }) => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.hostId) return;
    room.customRoles = room.customRoles.filter(r => r.id !== roleId);
    io.to(room.code).emit('room_update', getPublicRoomState(room));
  });

  // START GAME
  socket.on('start_game', (cb) => {
    const room = rooms[socket.roomCode];
    if (!room) return cb?.({ success: false, error: 'Room not found.' });
    if (socket.id !== room.hostId) return cb?.({ success: false, error: 'Only host can start.' });
    if (room.players.length < 4) return cb?.({ success: false, error: 'Need at least 4 players.' });
    assignRoles(room);
    cb?.({ success: true });
  });

  // SUBMIT GUESS (Police)
  socket.on('submit_guess', ({ guessedPlayerId }, cb) => {
    const room = rooms[socket.roomCode];
    if (!room || room.phase !== 'deduction') return cb?.({ success: false });
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.role?.id !== 'police') return cb?.({ success: false, error: 'Only police can guess.' });

    player.guess = guessedPlayerId;
    player.hasSubmitted = true;
    cb?.({ success: true });
    io.to(room.code).emit('room_update', getPublicRoomState(room));
    resolveRound(room);
  });

  // NEXT ROUND
  socket.on('next_round', () => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'result') return;
    assignRoles(room);
  });

  // BACK TO LOBBY
  socket.on('back_to_lobby', async () => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.hostId) return;

    // Persist final scores for this session
    try {
      const topScore = Math.max(...room.players.map(p => p.score));
      for (const p of room.players) {
        if (!p._dbId) continue;
        const isWinner = p.score === topScore;
        await db.updateRoomPlayerScore(room._dbId, p._dbId, p.score);
        await db.updatePlayerStats(p._dbId, p.score, isWinner);
      }
      await db.closeRoom(room._dbId, room.round);
    } catch (err) {
      console.error('[back_to_lobby] DB error:', err.message);
    }

    room.phase = 'lobby';
    room.roundResults = null;
    room.players.forEach(p => { p.role = null; p.guess = null; p.hasSubmitted = false; });
    io.to(room.code).emit('room_update', getPublicRoomState(room));
  });

  // CHAT
  socket.on('send_chat', async ({ text }) => {
    const room = rooms[socket.roomCode];
    if (!room || !text?.trim()) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    const msg = {
      type: 'player',
      playerId: socket.id,
      playerName: player.name,
      avatar: player.avatar,
      text: text.trim().slice(0, 200),
      timestamp: Date.now(),
    };
    room.chat.push(msg);
    if (room.chat.length > 100) room.chat = room.chat.slice(-100);
    io.to(room.code).emit('chat_message', msg);

    // Persist to DB (non-blocking)
    db.saveChatMessage(room._dbId, {
      playerUUID: player._dbId || null,
      playerName: player.name,
      avatar: player.avatar,
      type: 'player',
      text: msg.text,
    }).catch(() => {});
  });

  // DISCONNECT
  socket.on('disconnect', () => {
    const room = rooms[socket.roomCode];
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (player) {
      player.isConnected = false;
      console.log(`[-] ${player.name} disconnected from ${room.code}`);
      const sysMsg = { type: 'system', text: `${player.name} disconnected.`, timestamp: Date.now() };
      io.to(room.code).emit('chat_message', sysMsg);
      io.to(room.code).emit('room_update', getPublicRoomState(room));

      // Persist disconnect message (non-blocking)
      db.saveChatMessage(room._dbId, { type: 'system', text: sysMsg.text }).catch(() => {});

      // Clean up empty rooms after delay
      setTimeout(() => {
        if (room && room.players.every(p => !p.isConnected)) {
          console.log(`[Room] Cleaning up empty room: ${room.code}`);
          delete rooms[room.code];
        }
      }, 60000);
    }
  });
});

// ─── Game Logic ───────────────────────────────────────────────────────
function assignRoles(room) {
  const rolePool = shuffle(buildRolePool(room));
  room.round++;
  room.phase = 'reveal';
  room.roundResults = null;

  room.players.forEach((p, i) => {
    p.role = rolePool[i] || { ...CITIZEN_ROLE };
    p.guess = null;
    p.hasSubmitted = false;
  });

  io.to(room.code).emit('room_update', getPublicRoomState(room));
  room.players.forEach(p => io.to(p.id).emit('your_role', { role: p.role }));

  const timerDuration = (room.settings.revealTimer || 15) * 1000;
  room.timerEndsAt = Date.now() + timerDuration;
  io.to(room.code).emit('room_update', getPublicRoomState(room));

  room._revealTimer = setTimeout(() => {
    if (room.phase === 'reveal') startDeduction(room);
  }, timerDuration);
}

function startDeduction(room) {
  room.phase = 'deduction';
  const timerDuration = (room.settings.deductionTimer || 60) * 1000;
  room.timerEndsAt = Date.now() + timerDuration;
  io.to(room.code).emit('room_update', getPublicRoomState(room));
  room.players.forEach(p => io.to(p.id).emit('your_role', { role: p.role }));

  room._deductionTimer = setTimeout(() => {
    if (room.phase === 'deduction') {
      const police = room.players.find(p => p.role?.id === 'police');
      if (police && !police.hasSubmitted) {
        const others = room.players.filter(p => p.id !== police.id);
        police.guess = others[Math.floor(Math.random() * others.length)]?.id || null;
        police.hasSubmitted = true;
      }
      resolveRound(room);
    }
  }, timerDuration);
}

async function resolveRound(room) {
  clearTimeout(room._deductionTimer);
  clearTimeout(room._revealTimer);

  const results = computeRoundResults(room);
  room.roundResults = results;
  room.phase = 'result';
  room.timerEndsAt = null;

  const roleRevealPublic = {};
  room.players.forEach(p => { roleRevealPublic[p.id] = p.role; });
  results.roleReveal = roleRevealPublic;

  io.to(room.code).emit('room_update', getPublicRoomState(room));
  io.to(room.code).emit('round_results', results);

  // ── Persist round to DB ──────────────────────────────────────────
  try {
    const policePlayer = room.players.find(p => p.role?.id === 'police');
    const thiefPlayer  = room.players.find(p => p.role?.id === 'thief');

    const playerResults = room.players
      .filter(p => p._dbId && p.role)
      .map(p => ({
        playerUUID: p._dbId,
        playerName: p.name,
        roleId:     p.role.id,
        roleName:   p.role.name,
        roleEmoji:  p.role.emoji || '',
        points:     results.roundPoints[p.id] ?? 0,
      }));

    await db.saveRound(
      room._dbId,
      room.round,
      {
        caughtThief: results.caughtThief,
        policeName:  policePlayer?.name || null,
        thiefName:   thiefPlayer?.name  || null,
      },
      playerResults
    );
  } catch (err) {
    console.error('[resolveRound] DB error saving round:', err.message);
  }
}

// ─── Start Server ─────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;

db.connect().then(() => {
  server.listen(PORT, () => {
    console.log(`🎮 KQPT Server running on http://localhost:${PORT}`);
  });
});
