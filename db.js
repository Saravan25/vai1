// db.js — PostgreSQL database layer for KQPT
// Uses the 'pg' package (add to package.json: "pg": "^8.11.3")
//
// Set this env variable before starting:
//   DATABASE_URL=postgres://user:password@localhost:5432/kqpt

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/kqpt',
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected pool error:', err.message);
});

// ─── Test connection on startup ───────────────────────────────────────
async function connect() {
  try {
    const client = await pool.connect();
    console.log('[DB] PostgreSQL connected successfully.');
    client.release();
  } catch (err) {
    console.error('[DB] Connection failed:', err.message);
    console.error('[DB] Make sure DATABASE_URL is set and PostgreSQL is running.');
    process.exit(1);
  }
}

// ─── Players ──────────────────────────────────────────────────────────

/**
 * Upsert a player by name. Returns the player row (with UUID id).
 * Creates a new player if name doesn't exist yet.
 */
async function upsertPlayer(name, avatar) {
  const res = await pool.query(
    `INSERT INTO players (name, avatar, last_seen_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (LOWER(name))
     DO UPDATE SET avatar = EXCLUDED.avatar, last_seen_at = NOW()
     RETURNING *`,
    [name, avatar || '😊']
  );
  return res.rows[0];
}

/**
 * Fetch a player by name (case-insensitive). Returns null if not found.
 */
async function getPlayerByName(name) {
  const res = await pool.query(
    `SELECT * FROM players WHERE LOWER(name) = LOWER($1)`,
    [name]
  );
  return res.rows[0] || null;
}

/**
 * Increment a player's total score and games_played after a session ends.
 */
async function updatePlayerStats(playerUUID, scoreEarned, isWinner) {
  await pool.query(
    `UPDATE players
     SET total_score  = total_score + $2,
         games_played = games_played + 1,
         wins         = wins + $3,
         last_seen_at = NOW()
     WHERE id = $1`,
    [playerUUID, scoreEarned, isWinner ? 1 : 0]
  );
}

// ─── Rooms ────────────────────────────────────────────────────────────

/**
 * Insert a new room record when the host creates a room.
 */
async function createRoom(code, hostName, settings) {
  const res = await pool.query(
    `INSERT INTO rooms (code, host_name, settings)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [code, hostName, JSON.stringify(settings || {})]
  );
  return res.rows[0];
}

/**
 * Mark a room as ended and record total rounds played.
 */
async function closeRoom(roomUUID, totalRounds) {
  await pool.query(
    `UPDATE rooms
     SET ended_at = NOW(), total_rounds = $2
     WHERE id = $1`,
    [roomUUID, totalRounds]
  );
}

/**
 * Link a player to a room (called when a player joins).
 */
async function addPlayerToRoom(roomUUID, playerUUID) {
  await pool.query(
    `INSERT INTO room_players (room_id, player_id)
     VALUES ($1, $2)
     ON CONFLICT (room_id, player_id) DO NOTHING`,
    [roomUUID, playerUUID]
  );
}

/**
 * Update a player's final score in a room (called when game ends / back to lobby).
 */
async function updateRoomPlayerScore(roomUUID, playerUUID, finalScore) {
  await pool.query(
    `UPDATE room_players
     SET final_score = $3
     WHERE room_id = $1 AND player_id = $2`,
    [roomUUID, playerUUID, finalScore]
  );
}

// ─── Rounds ───────────────────────────────────────────────────────────

/**
 * Save a completed round and its per-player results.
 * playerResults: Array of { playerUUID, playerName, roleId, roleName, roleEmoji, points }
 */
async function saveRound(roomUUID, roundNum, { caughtThief, policeName, thiefName }, playerResults) {
  // Insert round row
  const roundRes = await pool.query(
    `INSERT INTO rounds (room_id, round_num, caught_thief, police_name, thief_name)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [roomUUID, roundNum, caughtThief, policeName || null, thiefName || null]
  );
  const roundId = roundRes.rows[0].id;

  // Insert per-player results
  for (const r of playerResults) {
    await pool.query(
      `INSERT INTO round_results (round_id, player_id, player_name, role_id, role_name, role_emoji, points)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [roundId, r.playerUUID, r.playerName, r.roleId, r.roleName, r.roleEmoji, r.points]
    );
  }

  return roundId;
}

// ─── Chat ─────────────────────────────────────────────────────────────

/**
 * Persist a chat message.
 */
async function saveChatMessage(roomUUID, { playerUUID, playerName, avatar, type, text }) {
  await pool.query(
    `INSERT INTO chat_messages (room_id, player_id, player_name, avatar, type, text)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [roomUUID, playerUUID || null, playerName || null, avatar || null, type || 'player', text]
  );
}

// ─── Leaderboard ──────────────────────────────────────────────────────

/**
 * Return top N players from the leaderboard view.
 */
async function getLeaderboard(limit = 20) {
  const res = await pool.query(
    `SELECT * FROM leaderboard LIMIT $1`,
    [limit]
  );
  return res.rows;
}

/**
 * Get room history with per-round summaries (for a stats page).
 */
async function getRoomHistory(roomCode) {
  const res = await pool.query(
    `SELECT r.*, ro.round_num, ro.caught_thief, ro.police_name, ro.thief_name, ro.played_at
     FROM rooms r
     JOIN rounds ro ON ro.room_id = r.id
     WHERE r.code = $1
     ORDER BY ro.round_num ASC`,
    [roomCode]
  );
  return res.rows;
}

module.exports = {
  connect,
  // players
  upsertPlayer,
  getPlayerByName,
  updatePlayerStats,
  // rooms
  createRoom,
  closeRoom,
  addPlayerToRoom,
  updateRoomPlayerScore,
  // rounds
  saveRound,
  // chat
  saveChatMessage,
  // leaderboard / history
  getLeaderboard,
  getRoomHistory,
};
