-- ─── KQPT PostgreSQL Schema ───────────────────────────────────────────
-- Run this once to set up all tables:
--   psql -U youruser -d yourdb -f schema.sql

-- Players (persistent profiles across sessions)
CREATE TABLE IF NOT EXISTS players (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name         TEXT NOT NULL,
  avatar       TEXT NOT NULL DEFAULT '😊',
  total_score  INTEGER NOT NULL DEFAULT 0,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins         INTEGER NOT NULL DEFAULT 0,   -- rounds where player had highest score
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Unique index so we can look up players by name
CREATE UNIQUE INDEX IF NOT EXISTS players_name_idx ON players (LOWER(name));

-- Rooms / game sessions
CREATE TABLE IF NOT EXISTS rooms (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code         CHAR(5) NOT NULL UNIQUE,
  host_name    TEXT NOT NULL,
  total_rounds INTEGER NOT NULL DEFAULT 0,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at     TIMESTAMPTZ,
  settings     JSONB NOT NULL DEFAULT '{}'
);

-- One row per player per room (captures final session score)
CREATE TABLE IF NOT EXISTS room_players (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id     UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  player_id   UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  final_score INTEGER NOT NULL DEFAULT 0,
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (room_id, player_id)
);

-- Individual rounds
CREATE TABLE IF NOT EXISTS rounds (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id     UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_num   INTEGER NOT NULL,
  caught_thief BOOLEAN NOT NULL DEFAULT FALSE,
  police_name TEXT,
  thief_name  TEXT,
  played_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Per-player result for each round
CREATE TABLE IF NOT EXISTS round_results (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id    UUID NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  player_id   UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  player_name TEXT NOT NULL,
  role_id     TEXT NOT NULL,
  role_name   TEXT NOT NULL,
  role_emoji  TEXT NOT NULL DEFAULT '',
  points      INTEGER NOT NULL DEFAULT 0
);

-- Chat logs
CREATE TABLE IF NOT EXISTS chat_messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id     UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  player_id   UUID,          -- NULL for system messages
  player_name TEXT,
  avatar      TEXT,
  type        TEXT NOT NULL DEFAULT 'player',  -- 'player' | 'system'
  text        TEXT NOT NULL,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Leaderboard view (top players by total score)
CREATE OR REPLACE VIEW leaderboard AS
SELECT
  p.id,
  p.name,
  p.avatar,
  p.total_score,
  p.games_played,
  p.wins,
  CASE WHEN p.games_played > 0
       THEN ROUND(p.total_score::NUMERIC / p.games_played, 1)
       ELSE 0
  END AS avg_score_per_game,
  p.last_seen_at
FROM players p
ORDER BY p.total_score DESC;
