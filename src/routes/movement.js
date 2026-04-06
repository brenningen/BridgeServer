// src/routes/movement.js
// Movement generation, publishing, and seat override endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { generateMitchellMovement, generateIndividualMovement, generateManualMovement, saveMovement } = require('../services/movementGenerator');
const { broadcast } = require('../realtime/events');

const router = express.Router();

// POST /tournaments/:tournamentId/movement/generate
router.post('/:tournamentId/movement/generate', requireDirector, function generateMovement(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const { sectionId, movementType, entryIds, boardsPerRound, numberOfRounds, numberOfTables, constraints, firstRoundPairings } = req.body;
  if (movementType !== 'manual' && (!entryIds || !Array.isArray(entryIds) || entryIds.length === 0)) {
    return res.sendError('validation_error', 'entryIds array is required.');
  }

  const sid = sectionId ? parseInt(sectionId.replace('s_', '')) : null;
  const numericEntryIds = entryIds ? entryIds.map(id => parseInt(id.replace('e_', ''))) : [];
  const bpr = boardsPerRound || tournament.boards_per_round || 3;
  const numRounds = numberOfRounds || tournament.number_of_rounds || 1;

  let numericFirstRoundPairings = null;
  if (firstRoundPairings && Array.isArray(firstRoundPairings)) {
    numericFirstRoundPairings = firstRoundPairings.map(p => ({
      ns: parseInt(p.ns.replace('e_', '')),
      ew: parseInt(p.ew.replace('e_', ''))
    }));
  }

  let rounds;
  try {
    if (movementType === 'manual') {
      const numTables = numberOfTables || 1;
      rounds = generateManualMovement(tid, sid, numRounds, numTables, bpr);
      db.prepare("UPDATE tournaments SET movement_type = 'manual' WHERE id = ?").run(tid);
    } else if (movementType === 'swiss') {
      // Swiss/Monrad: generate Mitchell skeleton; round-by-round pairings set manually after each round
      rounds = generateMitchellMovement(tid, sid, numericEntryIds, bpr, numRounds, numericFirstRoundPairings);
      db.prepare("UPDATE tournaments SET movement_type = 'swiss' WHERE id = ?").run(tid);
    } else if (tournament.tournament_type === 'pairs') {
      rounds = generateMitchellMovement(tid, sid, numericEntryIds, bpr, numRounds, numericFirstRoundPairings);
    } else {
      rounds = generateIndividualMovement(tid, sid, numericEntryIds, bpr, numRounds, constraints || {});
    }
  } catch (err) {
    return res.sendError('validation_error', err.message);
  }

  const summary = saveMovement(tid, sid, rounds);
  return res.sendData(summary, 201);
});

// GET /tournaments/:tournamentId/movement
router.get('/:tournamentId/movement', function getMovement(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { sectionId } = req.query;
  const sid = sectionId ? parseInt(sectionId.replace('s_', '')) : null;

  let roundsQuery = 'SELECT * FROM rounds WHERE tournament_id = ?';
  const params = [tid];
  if (sid) { roundsQuery += ' AND section_id = ?'; params.push(sid); }
  roundsQuery += ' ORDER BY round_number';

  const rounds = db.prepare(roundsQuery).all(...params);

  const result = rounds.map(round => {
    const assignments = db.prepare(
      'SELECT * FROM table_assignments WHERE round_id = ? ORDER BY table_number'
    ).all(round.id);

    const tables = assignments.map(ta => {
      const seats = db.prepare(`
        SELECT ts.seat, ts.player_id, ts.entry_id, p.full_name, e.display_name as entry_display_name
        FROM table_seats ts
        LEFT JOIN players p ON p.id = ts.player_id
        LEFT JOIN entries e ON e.id = ts.entry_id
        WHERE ts.table_assignment_id = ?
        ORDER BY CASE ts.seat WHEN 'N' THEN 1 WHEN 'S' THEN 2 WHEN 'E' THEN 3 WHEN 'W' THEN 4 END
      `).all(ta.id);

      return {
        tableAssignmentId: ta.id,
        tableNumber: ta.table_number,
        boardStart: ta.board_start,
        boardEnd: ta.board_end,
        seats: seats.map(s => ({
          seat: s.seat,
          playerId: s.player_id ? `pl_${s.player_id}` : null,
          playerName: s.full_name || null,
          entryId: s.entry_id ? `e_${s.entry_id}` : null,
          entryDisplayName: s.entry_display_name || null
        }))
      };
    });

    return { roundNumber: round.round_number, status: round.status, tables };
  });

  return res.sendData({ sectionId: sid ? `s_${sid}` : null, rounds: result });
});

// POST /tournaments/:tournamentId/movement/publish
router.post('/:tournamentId/movement/publish', requireDirector, function publishMovement(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { sectionId } = req.body;
  const sid = sectionId ? parseInt(sectionId.replace('s_', '')) : null;

  // Mark tournament as ready if it was draft or check_in_open
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (tournament && ['draft', 'check_in_open'].includes(tournament.status)) {
    db.prepare("UPDATE tournaments SET status = 'ready' WHERE id = ?").run(tid);
  }

  const publishedAt = new Date().toISOString();
  broadcast(`t_${tid}`, 'movement.published', { sectionId: sectionId || null, publishedAt });

  return res.sendData({ published: true, publishedAt });
});

// PATCH /tournaments/:tournamentId/movement/tables/:tableAssignmentId/seats
router.patch('/:tournamentId/movement/tables/:tableAssignmentId/seats', requireDirector, function overrideSeats(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const taId = parseInt(req.params.tableAssignmentId);
  const { seats, reason } = req.body;

  if (!seats || !Array.isArray(seats)) return res.sendError('validation_error', 'seats array is required.');

  const ta = db.prepare('SELECT * FROM table_assignments WHERE id = ? AND tournament_id = ?').get(taId, tid);
  if (!ta) return res.sendError('not_found', 'Table assignment not found.', undefined, 404);

  const getPlayerForEntry = db.prepare('SELECT player_id FROM entry_members WHERE entry_id = ? AND member_order = 1');

  const overrideSeats = db.transaction(() => {
    db.prepare('DELETE FROM table_seats WHERE table_assignment_id = ?').run(taId);
    for (const s of seats) {
      let pid = s.playerId ? parseInt(s.playerId.replace('pl_', '')) : null;
      const eid = s.entryId ? parseInt(s.entryId.replace('e_', '')) : null;
      if (!pid && eid) {
        const playerRow = getPlayerForEntry.get(eid);
        pid = playerRow ? playerRow.player_id : null;
      }
      db.prepare(
        'INSERT INTO table_seats (table_assignment_id, seat, player_id, entry_id) VALUES (?, ?, ?, ?)'
      ).run(taId, s.seat, pid, eid);
    }
    if (reason) {
      db.prepare(
        'INSERT INTO audit_log (tournament_id, action, entity_type, entity_id, data) VALUES (?, ?, ?, ?, ?)'
      ).run(tid, 'seat_override', 'table_assignment', taId, JSON.stringify({ reason, seats }));
    }
  });

  overrideSeats();
  broadcast(`t_${tid}`, 'movement.published', { tableAssignmentId: taId, reason });
  return res.sendData({ tableAssignmentId: taId, updated: true, reason });
});

module.exports = router;
