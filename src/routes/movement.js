// src/routes/movement.js
// Movement generation, publishing, and seat override endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { generateMitchellMovement, generateIndividualMovement, generateManualMovement, generateRunningDummyMovement, saveMovement } = require('../services/movementGenerator');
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
    } else if (tournament.tournament_type === 'running-dummy') {
      rounds = generateRunningDummyMovement(tid, sid, numericEntryIds, bpr, 7);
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

// GET /tournaments/:tournamentId/movement/suggest
// Returns dynamic movement suggestions based on current standings.
// For RunningDummy: suggests optimal shuffles to balance pairings and scores.
router.get('/:tournamentId/movement/suggest', requireDirector, function suggestMovement(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { sectionId, currentRound } = req.query;
  const sid = sectionId ? parseInt(sectionId.replace('s_', '')) : null;
  const curRound = currentRound ? parseInt(currentRound) : 1;

  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  // If not RunningDummy, return general advice
  if (tournament.tournament_type !== 'running-dummy') {
    return res.sendData({
      tournamentId: `t_${tid}`,
      suggestionType: 'not-applicable',
      message: 'Dynamic suggestions are tailored for RunningDummy tournaments.'
    });
  }

  // Get all entries for this tournament/section
  let entryQuery = 'SELECT id FROM entries WHERE tournament_id = ? AND deleted_at IS NULL';
  const params = [tid];
  if (sid) {
    entryQuery += ' AND section_id = ?';
    params.push(sid);
  }
  const entries = db.prepare(entryQuery).all(...params);
  const entryIds = entries.map(e => e.id);

  if (entryIds.length !== 7) {
    return res.sendData({
      tournationId: `t_${tid}`,
      suggestionType: 'warning',
      message: `RunningDummy requires exactly 7 entries. Currently have ${entryIds.length}.`
    });
  }

  // Get current standings and board results
  const standings = db.prepare(`
    SELECT e.id, e.display_name, COUNT(DISTINCT br.id) as boards_played, SUM(br.entry_score) as total_score
    FROM entries e
    LEFT JOIN board_results br ON br.entry_id = e.id AND br.tournament_id = ?
    WHERE e.tournament_id = ? AND e.deleted_at IS NULL
    GROUP BY e.id
    ORDER BY total_score DESC NULLS LAST
  `).all(tid, tid);

  // Get current round assignments
  let currentRoundAssignments = [];
  if (curRound > 0) {
    const roundData = db.prepare(`
      SELECT ts.entry_id, ts.seat, ta.table_number
      FROM table_seats ts
      JOIN table_assignments ta ON ta.id = ts.table_assignment_id
      JOIN rounds r ON r.id = ta.round_id
      WHERE r.tournament_id = ? AND r.round_number = ?
    `).all(tid, curRound);
    currentRoundAssignments = roundData;
  }

  // Calculate pairing imbalance
  const pairingCounts = {};
  entryIds.forEach(id => pairingCounts[id] = 0);
  
  const pairings = db.prepare(`
    SELECT ts1.entry_id as entry1, ts2.entry_id as entry2
    FROM table_seats ts1
    JOIN table_seats ts2 ON ts1.table_assignment_id = ts2.table_assignment_id
      AND ts1.seat IN ('N','E') AND ts2.seat IN ('S','W')
    WHERE ts1.entry_id < ts2.entry_id
  `).all();

  const pairingCombos = {};
  pairings.forEach(p => {
    const key = [p.entry1, p.entry2].sort().join('-');
    pairingCombos[key] = (pairingCombos[key] || 0) + 1;
    pairingCounts[p.entry1] = (pairingCounts[p.entry1] || 0) + 1;
    pairingCounts[p.entry2] = (pairingCounts[p.entry2] || 0) + 1;
  });

  // Detect imbalances
  const pairingValues = Object.values(pairingCounts);
  const avgPairings = pairingValues.reduce((a, b) => a + b, 0) / pairingValues.length;
  const maxPairings = Math.max(...pairingValues);
  const minPairings = Math.min(...pairingValues);
  const pairingImbalance = maxPairings - minPairings;

  // Suggest shuffle if imbalance is > 1
  let suggestions = [];
  if (pairingImbalance > 1) {
    suggestions.push({
      type: 'shuffle-recommendation',
      severity: pairingImbalance > 2 ? 'high' : 'medium',
      message: `Pairing imbalance detected (range: ${minPairings}-${maxPairings}). Consider shuffling to balance`,
      imbalanceScore: pairingImbalance
    });
  }

  // Suggest score-based optimization
  const scoreValues = standings.map(s => s.total_score || 0);
  const scoreRange = Math.max(...scoreValues) - Math.min(...scoreValues);
  if (scoreRange > 5) {
    const topPlayer = standings[0];
    const bottomPlayer = standings[standings.length - 1];
    suggestions.push({
      type: 'score-balancing',
      message: `Score spread is ${scoreRange}pts. Future pairings can balance ${topPlayer.display_name} (top) vs ${bottomPlayer.display_name} (bottom).`,
      scoreRange
    });
  }

  // Provide next round structure if available
  const nextRound = curRound + 1;
  const nextRoundStructure = db.prepare(`
    SELECT ta.table_number, ts.seat, ts.entry_id
    FROM table_assignments ta
    JOIN rounds r ON r.id = ta.round_id
    LEFT JOIN table_seats ts ON ts.table_assignment_id = ta.id
    WHERE r.tournament_id = ? AND r.round_number = ?
    ORDER BY ta.table_number, CASE ts.seat WHEN 'N' THEN 1 WHEN 'S' THEN 2 WHEN 'E' THEN 3 WHEN 'W' THEN 4 END
  `).all(tid, nextRound);

  return res.sendData({
    tournamentId: `t_${tid}`,
    currentRound: curRound,
    suggestions,
    pairingMetrics: {
      avgPairingsPerPlayer: avgPairings,
      minPairings,
      maxPairings,
      imbalance: pairingImbalance
    },
    standings: standings.map(s => ({
      entryId: `e_${s.id}`,
      displayName: s.display_name,
      boardsPlayed: s.boards_played,
      totalScore: s.total_score
    })),
    nextRoundPreview: nextRound <= 7 ? {
      roundNumber: nextRound,
      tables: nextRoundStructure.length > 0 ? 'scheduled' : 'not-generated'
    } : null
  });
});

module.exports = router;
