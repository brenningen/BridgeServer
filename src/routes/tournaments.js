// src/routes/tournaments.js
// Handles tournament CRUD: create, read, update, list, finalize.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { broadcast } = require('../realtime/events');

const router = express.Router();

function formatTournament(row) {
  return {
    tournamentId: `t_${row.id}`,
    name: row.name,
    venue: row.venue,
    startsAt: row.starts_at,
    timezone: row.timezone,
    status: row.status,
    tournamentType: row.tournament_type,
    scoringMethod: row.scoring_method,
    movementType: row.movement_type,
    boardsPerRound: row.boards_per_round,
    numberOfRounds: row.number_of_rounds,
    totalBoards: row.total_boards,
    confirmationRequired: !!row.confirmation_required,
    liveStandingsVisible: !!row.live_standings_visible
  };
}

// POST /tournaments
router.post('/', requireDirector, function createTournament(req, res) {
  const db = getDb();
  const {
    name, venue, startsAt, timezone, tournamentType, scoringMethod,
    movementType, boardsPerRound, numberOfRounds, totalBoards,
    confirmationRequired, liveStandingsVisible
  } = req.body;

  if (!name) return res.sendError('validation_error', 'name is required.');
  if (!tournamentType || !['pairs', 'individual'].includes(tournamentType)) {
    return res.sendError('validation_error', 'tournamentType must be "pairs" or "individual".');
  }
  if (!numberOfRounds || numberOfRounds < 1) {
    return res.sendError('validation_error', 'numberOfRounds must be at least 1.');
  }

  const result = db.prepare(`
    INSERT INTO tournaments
      (name, venue, starts_at, timezone, tournament_type, scoring_method, movement_type,
       boards_per_round, number_of_rounds, total_boards, confirmation_required, live_standings_visible)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name, venue || null, startsAt || null, timezone || null,
    tournamentType, scoringMethod || 'matchpoints', movementType || null,
    boardsPerRound || 3, numberOfRounds, totalBoards || null,
    confirmationRequired !== false ? 1 : 0,
    liveStandingsVisible !== false ? 1 : 0
  );

  const id = result.lastInsertRowid;
  return res.sendData({ tournamentId: `t_${id}`, status: 'draft' }, 201);
});

// GET /tournaments
router.get('/', function listTournaments(req, res) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM tournaments ORDER BY created_at DESC').all();
  return res.sendData(rows.map(formatTournament));
});

// GET /tournaments/:tournamentId
router.get('/:tournamentId', function getTournament(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const row = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Tournament not found.', undefined, 404);
  return res.sendData(formatTournament(row));
});

// PATCH /tournaments/:tournamentId
router.patch('/:tournamentId', requireDirector, function updateTournament(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const row = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const allowed = ['name', 'venue', 'starts_at', 'timezone', 'scoring_method', 'movement_type',
    'boards_per_round', 'number_of_rounds', 'total_boards', 'confirmation_required',
    'live_standings_visible', 'status'];

  const fieldMap = {
    name: 'name', venue: 'venue', startsAt: 'starts_at', timezone: 'timezone',
    scoringMethod: 'scoring_method', movementType: 'movement_type',
    boardsPerRound: 'boards_per_round', numberOfRounds: 'number_of_rounds',
    totalBoards: 'total_boards', confirmationRequired: 'confirmation_required',
    liveStandingsVisible: 'live_standings_visible', status: 'status'
  };

  const sets = [];
  const values = [];
  for (const [key, col] of Object.entries(fieldMap)) {
    if (req.body[key] !== undefined) {
      sets.push(`${col} = ?`);
      values.push(typeof req.body[key] === 'boolean' ? (req.body[key] ? 1 : 0) : req.body[key]);
    }
  }

  if (sets.length === 0) return res.sendError('validation_error', 'No valid fields to update.');

  values.push(id);
  db.prepare(`UPDATE tournaments SET ${sets.join(', ')} WHERE id = ?`).run(...values);

  const updated = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  broadcast(`t_${id}`, 'tournament.updated', { tournamentId: `t_${id}`, status: updated.status });
  return res.sendData(formatTournament(updated));
});

// POST /tournaments/:tournamentId/finalize
router.post('/:tournamentId/finalize', requireDirector, function finalizeTournament(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const row = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const finalizedAt = new Date().toISOString();
  db.prepare("UPDATE tournaments SET status = 'completed' WHERE id = ?").run(id);
  broadcast(`t_${id}`, 'tournament.updated', { tournamentId: `t_${id}`, status: 'completed' });

  return res.sendData({ tournamentId: `t_${id}`, status: 'completed', finalizedAt });
});

// POST /tournaments/:tournamentId/sections
router.post('/:tournamentId/sections', requireDirector, function createSection(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const { name } = req.body;
  if (!name) return res.sendError('validation_error', 'name is required.');

  const count = db.prepare('SELECT COUNT(*) as c FROM sections WHERE tournament_id = ?').get(id).c;
  const result = db.prepare(
    'INSERT INTO sections (tournament_id, name, section_order) VALUES (?, ?, ?)'
  ).run(id, name, count + 1);

  return res.sendData({ sectionId: `s_${result.lastInsertRowid}`, name, sectionOrder: count + 1 }, 201);
});

// GET /tournaments/:tournamentId/sections
router.get('/:tournamentId/sections', function listSections(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const rows = db.prepare('SELECT * FROM sections WHERE tournament_id = ? ORDER BY section_order').all(id);
  return res.sendData(rows.map(r => ({
    sectionId: `s_${r.id}`,
    name: r.name,
    sectionOrder: r.section_order
  })));
});

module.exports = router;
