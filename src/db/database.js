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
    "ALTER TABLE players ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1"
  ];
  for (const sql of migrations) {
    try { db.prepare(sql).run(); } catch(e) { /* column already exists */ }
  }

  return db;
}

function getDb() {
  if (!db) throw new Error('Database not initialised. Call openDatabase() first.');
  return db;
}

module.exports = { openDatabase, getDb };
