// src/db/database.js
// Opens and initialises the SQLite database, runs schema migrations on startup.

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '../../data/bridge.db');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

let db;

function openDatabase() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schema);

  // Migrations: add columns that didn't exist in the original schema
  const migrations = [
    "ALTER TABLE players ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE sim_tournaments ADD COLUMN site_name TEXT",
    "ALTER TABLE sim_tournaments ADD COLUMN external_tournament_id TEXT",
    "ALTER TABLE sim_boards ADD COLUMN makeable_contracts TEXT",
    "ALTER TABLE tournaments ADD COLUMN sim_pairs_tournament_id INTEGER REFERENCES sim_tournaments(id)",
    "ALTER TABLE board_results ADD COLUMN tricks_taken INTEGER"
  ];
  for (const sql of migrations) {
    try { db.prepare(sql).run(); } catch(e) { /* column already exists */ }
  }

  // Fix any tables whose FK references were rewritten to point at _tournaments_old
  // (happens when the previous migration ran without legacy_alter_table = ON)
  const brokenTables = {
    sections: `CREATE TABLE sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
      name TEXT NOT NULL,
      section_order INTEGER NOT NULL DEFAULT 1
    )`,
    entries: `CREATE TABLE entries (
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
    )`,
    rounds: `CREATE TABLE rounds (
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
    )`,
    table_assignments: `CREATE TABLE table_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
      section_id INTEGER REFERENCES sections(id),
      round_id INTEGER NOT NULL REFERENCES rounds(id),
      round_number INTEGER NOT NULL,
      table_number INTEGER NOT NULL,
      board_start INTEGER NOT NULL,
      board_end INTEGER NOT NULL
    )`,
    board_results: `CREATE TABLE board_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tournament_id INTEGER NOT NULL REFERENCES tournaments(id),
      round_number INTEGER NOT NULL,
      table_number INTEGER NOT NULL,
      board_number INTEGER NOT NULL,
      contract_level INTEGER,
      contract_strain TEXT,
      doubled_state TEXT DEFAULT 'undoubled',
      declarer_direction TEXT,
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
    )`
  };
  const hasBroken = Object.keys(brokenTables).some(tbl => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
    return row && row.sql.includes('_tournaments_old');
  });
  if (hasBroken) {
    db.pragma('foreign_keys = OFF');
    db.pragma('legacy_alter_table = ON');
    db.transaction(() => {
      for (const [tbl, createSql] of Object.entries(brokenTables)) {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
        if (!row || !row.sql.includes('_tournaments_old')) continue;
        db.exec(`ALTER TABLE ${tbl} RENAME TO _${tbl}_fix`);
        db.exec(createSql);
        const cols = db.pragma(`table_info(_${tbl}_fix)`).map(c => c.name);
        const newCols = db.pragma(`table_info(${tbl})`).map(c => c.name);
        const shared = cols.filter(c => newCols.includes(c)).join(', ');
        db.exec(`INSERT INTO ${tbl} (${shared}) SELECT ${shared} FROM _${tbl}_fix`);
        db.exec(`DROP TABLE _${tbl}_fix`);
      }
    })();
    db.pragma('legacy_alter_table = OFF');
    db.pragma('foreign_keys = ON');
  }

  // Rebuild tournaments table to:
  //   1. Replace tournament_type CHECK to include 'running-dummy' and 'simple'
  //   2. Add scoring_format and is_swiss columns
  //   3. Migrate old tournament_type='simpairs' rows to tournament_type='pairs', scoring_format='simpairs'
  const tDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tournaments'").get();
  // Needs rebuild if scoring_format or is_swiss columns are missing,
  // OR if tournament_type's CHECK constraint is missing 'running-dummy'
  const hasNewCols = tDef && tDef.sql.includes('scoring_format') && tDef.sql.includes('is_swiss');
  const hasSimple = tDef && tDef.sql.includes("'simple'");
  const hasNumberOfTables = tDef && tDef.sql.includes('number_of_tables');
  const needsRebuild = !hasNewCols || !hasSimple || !hasNumberOfTables;
  if (needsRebuild) {
    db.pragma('foreign_keys = OFF');
    db.pragma('legacy_alter_table = ON');
    db.transaction(() => {
      db.exec('ALTER TABLE tournaments RENAME TO _tournaments_old');
      db.exec(`
        CREATE TABLE tournaments (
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
          sim_pairs_tournament_id INTEGER REFERENCES sim_tournaments(id),
          status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','check_in_open','ready','in_progress','paused','completed','cancelled')),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      // Migrate: old tournament_type='simpairs' becomes tournament_type='pairs', scoring_format='simpairs'
      db.exec(`
        INSERT INTO tournaments
          (id, name, venue, starts_at, timezone,
           tournament_type, scoring_format, is_swiss,
           scoring_method, movement_type,
           boards_per_round, number_of_rounds, total_boards,
           number_of_tables,
           confirmation_required, live_standings_visible,
           sim_pairs_tournament_id, status, created_at)
        SELECT
          id, name, venue, starts_at, timezone,
          CASE WHEN tournament_type = 'simpairs' THEN 'pairs' ELSE tournament_type END,
          CASE WHEN tournament_type = 'simpairs' THEN 'simpairs' ELSE 'duplicate' END,
          0,
          scoring_method, movement_type,
          boards_per_round, number_of_rounds, total_boards,
          1,
          confirmation_required, live_standings_visible,
          sim_pairs_tournament_id, status, created_at
        FROM _tournaments_old
      `);
      db.exec('DROP TABLE _tournaments_old');
    })();
    db.pragma('legacy_alter_table = OFF');
    db.pragma('foreign_keys = ON');
  }

  return db;
}

function getDb() {
  if (!db) throw new Error('Database not initialised. Call openDatabase() first.');
  return db;
}

module.exports = { openDatabase, getDb };
