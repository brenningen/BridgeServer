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
    numberOfTables: row.number_of_tables || 1,
    scoringFormat: row.scoring_format || 'duplicate',
    isSwiss: !!row.is_swiss,
    scoringMethod: row.scoring_method,
    movementType: row.movement_type,
    boardsPerRound: row.boards_per_round,
    numberOfRounds: row.number_of_rounds,
    totalBoards: row.total_boards,
    confirmationRequired: !!row.confirmation_required,
    liveStandingsVisible: !!row.live_standings_visible,
    simPairsTournamentId: row.sim_pairs_tournament_id ? `sp_${row.sim_pairs_tournament_id}` : null
  };
}

// POST /tournaments
router.post('/', requireDirector, function createTournament(req, res) {
  const db = getDb();
  const {
    name, venue, startsAt, timezone, tournamentType, scoringFormat, isSwiss, scoringMethod,
    movementType, boardsPerRound, numberOfRounds, numberOfTables, totalBoards,
    confirmationRequired, liveStandingsVisible, simPairsTournamentId
  } = req.body;

  if (!name) return res.sendError('validation_error', 'name is required.');
  if (!tournamentType || !['pairs', 'individual', 'running-dummy', 'simple'].includes(tournamentType)) {
    return res.sendError('validation_error', 'tournamentType must be "pairs", "individual", "running-dummy", or "simple".');
  }
  const fmt = scoringFormat || 'duplicate';
  if (!['duplicate', 'simpairs'].includes(fmt)) {
    return res.sendError('validation_error', 'scoringFormat must be "duplicate" or "simpairs".');
  }
  if (fmt === 'simpairs' && !simPairsTournamentId) {
    return res.sendError('validation_error', 'simPairsTournamentId is required for SimPairs tournaments.');
  }
  if (boardsPerRound !== undefined && (!Number.isInteger(boardsPerRound) || boardsPerRound < 1)) {
    return res.sendError('validation_error', 'boardsPerRound must be a positive integer.');
  }
  if (numberOfTables !== undefined && (!Number.isInteger(numberOfTables) || numberOfTables < 1)) {
    return res.sendError('validation_error', 'numberOfTables must be a positive integer.');
  }
  if (tournamentType !== 'simple' && (!numberOfRounds || numberOfRounds < 1)) {
    return res.sendError('validation_error', 'numberOfRounds must be at least 1.');
  }
  const effectiveNumberOfRounds = numberOfRounds || 1;

  const simId = simPairsTournamentId ? parseInt(String(simPairsTournamentId).replace('sp_', '')) : null;

  const result = db.prepare(`
    INSERT INTO tournaments
      (name, venue, starts_at, timezone, tournament_type, scoring_format, is_swiss,
       scoring_method, movement_type,
      boards_per_round, number_of_rounds, number_of_tables, total_boards, confirmation_required, live_standings_visible,
       sim_pairs_tournament_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name, venue || null, startsAt || null, timezone || null,
    tournamentType, fmt, isSwiss ? 1 : 0,
    scoringMethod || 'matchpoints', movementType || null,
    boardsPerRound === undefined ? 3 : boardsPerRound, effectiveNumberOfRounds,
    numberOfTables === undefined ? 1 : numberOfTables, totalBoards || null,
    confirmationRequired !== false ? 1 : 0,
    liveStandingsVisible !== false ? 1 : 0,
    simId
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
    'boards_per_round', 'number_of_rounds', 'number_of_tables', 'total_boards', 'confirmation_required',
    'live_standings_visible', 'status'];

  const fieldMap = {
    name: 'name', venue: 'venue', startsAt: 'starts_at', timezone: 'timezone',
    scoringMethod: 'scoring_method', scoringFormat: 'scoring_format', isSwiss: 'is_swiss',
    movementType: 'movement_type',
    boardsPerRound: 'boards_per_round', numberOfRounds: 'number_of_rounds', numberOfTables: 'number_of_tables',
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

  if (req.body.boardsPerRound !== undefined &&
      (!Number.isInteger(req.body.boardsPerRound) || req.body.boardsPerRound < 1)) {
    return res.sendError('validation_error', 'boardsPerRound must be a positive integer.');
  }
  if (req.body.numberOfTables !== undefined &&
      (!Number.isInteger(req.body.numberOfTables) || req.body.numberOfTables < 1)) {
    return res.sendError('validation_error', 'numberOfTables must be a positive integer.');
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

// DELETE /tournaments/:tournamentId
router.delete('/:tournamentId', requireDirector, function deleteTournament(req, res) {
  const db = getDb();
  const id = parseInt(req.params.tournamentId.replace('t_', ''));
  const row = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  if (!row) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  // Cascade delete all tournament data
  db.transaction(() => {
    const roundIds = db.prepare('SELECT id FROM rounds WHERE tournament_id = ?').all(id).map(r => r.id);
    for (const rid of roundIds) {
      const taIds = db.prepare('SELECT id FROM table_assignments WHERE round_id = ?').all(rid).map(a => a.id);
      for (const taId of taIds) {
        db.prepare('DELETE FROM table_seats WHERE table_assignment_id = ?').run(taId);
      }
      db.prepare('DELETE FROM table_assignments WHERE round_id = ?').run(rid);
    }
    db.prepare('DELETE FROM rounds WHERE tournament_id = ?').run(id);

    const brIds = db.prepare('SELECT id FROM board_results WHERE tournament_id = ?').all(id).map(r => r.id);
    for (const brId of brIds) {
      db.prepare('DELETE FROM board_result_entry_mappings WHERE board_result_id = ?').run(brId);
    }
    db.prepare('DELETE FROM board_results WHERE tournament_id = ?').run(id);

    const entryIds = db.prepare('SELECT id FROM entries WHERE tournament_id = ?').all(id).map(e => e.id);
    for (const eid of entryIds) {
      db.prepare('DELETE FROM entry_members WHERE entry_id = ?').run(eid);
    }
    db.prepare('DELETE FROM entries WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM sections WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM player_sessions WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM access_tokens WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM director_messages WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM audit_log WHERE tournament_id = ?').run(id);
    db.prepare('DELETE FROM tournaments WHERE id = ?').run(id);
  })();

  return res.sendData({ tournamentId: `t_${id}`, deleted: true });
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
