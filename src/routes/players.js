// src/routes/players.js
// Player creation, lookup, and activation management.

const express = require('express');
const { getDb } = require('../db/database');

const router = express.Router();

function formatPlayer(row) {
  return {
    playerId: `pl_${row.id}`,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    memberId: row.member_id,
    isActive: row.is_active !== 0
  };
}

// POST /players
router.post('/', function createPlayer(req, res) {
  const db = getDb();
  const { fullName, email, phone, memberId } = req.body;
  if (!fullName) return res.sendError('validation_error', 'fullName is required.');

  const result = db.prepare(
    'INSERT INTO players (full_name, email, phone, member_id) VALUES (?, ?, ?, ?)'
  ).run(fullName, email || null, phone || null, memberId || null);

  const row = db.prepare('SELECT * FROM players WHERE id = ?').get(result.lastInsertRowid);
  return res.sendData(formatPlayer(row), 201);
});

// GET /players[?search=...&includeInactive=true]
router.get('/', function listPlayers(req, res) {
  const db = getDb();
  const { search, includeInactive } = req.query;
  const activeFilter = includeInactive === 'true' ? '' : ' AND is_active = 1';

  let rows;
  if (search) {
    const like = `%${search}%`;
    rows = db.prepare(
      `SELECT * FROM players WHERE (full_name LIKE ? OR email LIKE ? OR member_id LIKE ?)${activeFilter} ORDER BY full_name`
    ).all(like, like, like);
  } else {
    rows = db.prepare(`SELECT * FROM players WHERE 1=1${activeFilter} ORDER BY full_name`).all();
  }
  return res.sendData(rows.map(formatPlayer));
});

// GET /players/:playerId
router.get('/:playerId', function getPlayer(req, res) {
  const db = getDb();
  const id = parseInt(req.params.playerId.replace('pl_', ''));
  const row = db.prepare('SELECT * FROM players WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Player not found.', undefined, 404);
  return res.sendData(formatPlayer(row));
});

// PATCH /players/:playerId  — toggle active status
router.patch('/:playerId', function updatePlayer(req, res) {
  const db = getDb();
  const id = parseInt(req.params.playerId.replace('pl_', ''));
  const row = db.prepare('SELECT * FROM players WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Player not found.', undefined, 404);

  const { isActive } = req.body;
  if (typeof isActive !== 'boolean') return res.sendError('validation_error', 'isActive (boolean) is required.');

  db.prepare('UPDATE players SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
  const updated = db.prepare('SELECT * FROM players WHERE id = ?').get(id);
  return res.sendData(formatPlayer(updated));
});

module.exports = router;
