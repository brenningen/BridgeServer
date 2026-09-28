-- tournaments
CREATE TABLE IF NOT EXISTS tournaments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  venue TEXT,
  starts_at TEXT,
  timezone TEXT,
  tournament_type TEXT NOT NULL CHECK(tournament_type IN ('pairs','individual','running-dummy','simple')),
  scoring_format TEXT NOT NULL DEFAULT 'duplicate' CHECK(scoring_format IN ('duplicate','simpairs')),
  is_swiss INTEGER NOT NULL DEFAULT 0,
  scoring_method TEXT DEFAULT 'matchpoints',
  movement_type TEXT,
  boards_per_round INTEGER NOT NULL DEFAULT 3,
  number_of_rounds INTEGER NOT NULL,
  number_of_tables INTEGER NOT NULL DEFAULT 1,
  total_boards INTEGER,
  confirmation_required INTEGER NOT NULL DEFAULT 1,
  live_standings_visible INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','check_in_open','ready','in_progress','paused','completed','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- sections
CREATE TABLE IF NOT EXISTS sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  name TEXT NOT NULL,
  section_order INTEGER NOT NULL DEFAULT 1
);

-- players
CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  member_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- entries
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  section_id INTEGER REFERENCES sections(id),
  entry_type TEXT NOT NULL CHECK(entry_type IN ('pair','individual')),
  entry_number INTEGER,
  display_name TEXT,
  registration_status TEXT NOT NULL DEFAULT 'registered',
  check_in_status TEXT NOT NULL DEFAULT 'not_checked_in',
  notes TEXT,
  deleted_at TEXT
);

-- entry_members
CREATE TABLE IF NOT EXISTS entry_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES entries(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  member_order INTEGER NOT NULL DEFAULT 1,
  is_primary_contact INTEGER NOT NULL DEFAULT 0
);

-- access_tokens (magic link tokens for players)
CREATE TABLE IF NOT EXISTS access_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  token TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- player_sessions
CREATE TABLE IF NOT EXISTS player_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  player_id INTEGER NOT NULL,
  session_token TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL
);

-- rounds
CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  section_id INTEGER REFERENCES sections(id),
  round_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','open','closed')),
  opened_at TEXT,
  closed_at TEXT,
  timer_started_at TEXT,
  timer_duration_seconds INTEGER,
  UNIQUE(tournament_id, round_number)
);

-- table_assignments
CREATE TABLE IF NOT EXISTS table_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  section_id INTEGER REFERENCES sections(id),
  round_id INTEGER NOT NULL REFERENCES rounds(id),
  round_number INTEGER NOT NULL,
  table_number INTEGER NOT NULL,
  board_start INTEGER NOT NULL,
  board_end INTEGER NOT NULL
);

-- table_seats
CREATE TABLE IF NOT EXISTS table_seats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_assignment_id INTEGER NOT NULL REFERENCES table_assignments(id),
  seat TEXT NOT NULL CHECK(seat IN ('N','S','E','W')),
  player_id INTEGER REFERENCES players(id),
  entry_id INTEGER REFERENCES entries(id)
);

-- board_results
CREATE TABLE IF NOT EXISTS board_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  round_number INTEGER NOT NULL,
  table_number INTEGER NOT NULL,
  board_number INTEGER NOT NULL,
  contract_level INTEGER,
  contract_strain TEXT,
  doubled_state TEXT DEFAULT 'undoubled',
  declarer_direction TEXT,
  tricks_taken INTEGER,
  trick_delta INTEGER,
  calculated_raw_score INTEGER,
  score_direction TEXT,
  status TEXT NOT NULL DEFAULT 'entered' CHECK(status IN ('entered','pending_confirmation','confirmed','disputed','adjusted','void')),
  entered_by_player_id INTEGER,
  confirmed_by_player_id INTEGER,
  confirmed_at TEXT,
  dispute_reason TEXT,
  adjustment_type TEXT,
  assigned_ns_score INTEGER,
  assigned_ew_score INTEGER,
  adjustment_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- board_result_entry_mappings
CREATE TABLE IF NOT EXISTS board_result_entry_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_result_id INTEGER NOT NULL REFERENCES board_results(id),
  entry_id INTEGER NOT NULL REFERENCES entries(id),
  seat TEXT NOT NULL,
  compass_group TEXT NOT NULL,
  score_direction TEXT NOT NULL
);

-- director_messages
CREATE TABLE IF NOT EXISTS director_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
  target_type TEXT NOT NULL,
  target_table_number INTEGER,
  target_entry_id INTEGER,
  message_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- audit_log
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- sim_tournaments (simultaneous pairs reference databases)
CREATE TABLE IF NOT EXISTS sim_tournaments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  name TEXT NOT NULL,
  date TEXT,
  source_url TEXT,
  site_name TEXT,
  external_tournament_id TEXT,
  total_boards INTEGER,
  imported_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- sim_boards (hand/board data parsed from PBN file)
CREATE TABLE IF NOT EXISTS sim_boards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_tournament_id INTEGER NOT NULL REFERENCES sim_tournaments(id),
  board_number INTEGER NOT NULL,
  dealer TEXT,
  vulnerability TEXT,
  deal_string TEXT,
  hcp_north INTEGER,
  hcp_south INTEGER,
  hcp_east INTEGER,
  hcp_west INTEGER,
  makeable_contracts TEXT,
  UNIQUE(sim_tournament_id, board_number)
);

-- sim_frequencies (overall frequency CSV data per board/score)
CREATE TABLE IF NOT EXISTS sim_frequencies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_tournament_id INTEGER NOT NULL REFERENCES sim_tournaments(id),
  board_number INTEGER NOT NULL,
  score INTEGER NOT NULL,
  frequency INTEGER NOT NULL,
  fac_freq REAL,
  ns_matchpoints REAL,
  ew_matchpoints REAL
);

-- sim_board_commentary (text extracted from commentary PDF per board)
CREATE TABLE IF NOT EXISTS sim_board_commentary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_tournament_id INTEGER NOT NULL REFERENCES sim_tournaments(id),
  board_number INTEGER NOT NULL,
  commentary_text TEXT,
  UNIQUE(sim_tournament_id, board_number)
);

-- director_tokens (simple static tokens for director auth)
CREATE TABLE IF NOT EXISTS director_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
