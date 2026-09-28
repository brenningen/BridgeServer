// src/routes/movement.js
// Movement generation, publishing, and seat override endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector, requireAuth } = require('../middleware/auth');
const { generateMitchellMovement, generateIndividualMovement, generateManualMovement, generateRunningDummyMovement, saveMovement } = require('../services/movementGenerator');
const { broadcast } = require('../realtime/events');

const router = express.Router();

function refreshResultMappings(db, boardResultId, assignmentId) {
  db.prepare('DELETE FROM board_result_entry_mappings WHERE board_result_id = ?').run(boardResultId);
  const seats = db.prepare('SELECT seat, entry_id FROM table_seats WHERE table_assignment_id = ?').all(assignmentId);
  const insertMapping = db.prepare(`
    INSERT INTO board_result_entry_mappings (board_result_id, entry_id, seat, compass_group, score_direction)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const seat of seats) {
    if (!seat.entry_id) continue;
    const compassGroup = seat.seat === 'N' || seat.seat === 'S' ? 'NS' : 'EW';
    insertMapping.run(boardResultId, seat.entry_id, seat.seat, compassGroup, compassGroup);
  }
}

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
  const bpr = boardsPerRound === undefined ? (tournament.boards_per_round || 3) : boardsPerRound;
  if (!Number.isInteger(bpr) || bpr < 1) {
    return res.sendError('validation_error', 'boardsPerRound must be a positive integer.');
  }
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

// POST /tournaments/:tournamentId/movement/hands
// Create one live hand/table assignment without pre-generating movement.
router.post('/:tournamentId/movement/hands', requireAuth, function createHandMovement(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { handNumber, boardNumber, tables } = req.body;

  if (req.playerId && req.tournamentId !== tid) {
    return res.sendError('forbidden', 'This player session does not belong to the tournament.', undefined, 403);
  }

  if (!Number.isInteger(handNumber) || handNumber < 1) {
    return res.sendError('validation_error', 'handNumber must be a positive integer.');
  }
  if (!Number.isInteger(boardNumber) || boardNumber < 1) {
    return res.sendError('validation_error', 'boardNumber must be a positive integer.');
  }
  if (!Array.isArray(tables) || tables.length < 1) {
    return res.sendError('validation_error', 'tables must contain at least one table assignment.');
  }

  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);
  const checkedInEntries = db.prepare(`
    SELECT e.id
    FROM entries e
    WHERE e.tournament_id = ? AND e.check_in_status = 'checked_in' AND e.deleted_at IS NULL
  `).all(tid).map(entry => entry.id);
  if (checkedInEntries.length === 0) {
    return res.sendError('validation_error', 'At least one checked-in entry is required before assigning a hand.');
  }

  const validEntryIds = new Set(checkedInEntries);
  const entryIds = new Set();
  let emptySeats = 0;
  const tableNumbers = new Set();
  for (const table of tables) {
    if (!Number.isInteger(table.tableNumber) || !Array.isArray(table.seats)) {
      return res.sendError('validation_error', 'Each table needs tableNumber and seats.');
    }
    if (tableNumbers.has(table.tableNumber) || table.seats.length !== 4) {
      return res.sendError('validation_error', 'Each table must have a unique number and exactly four seats.');
    }
    tableNumbers.add(table.tableNumber);
    const seatNames = new Set();
    for (const seat of table.seats) {
      if (!['N', 'S', 'E', 'W'].includes(seat.seat)) {
        return res.sendError('validation_error', 'Each seat needs a valid seat.');
      }
      if (seatNames.has(seat.seat)) {
        return res.sendError('validation_error', 'Each seat may only be specified once per table.');
      }
      seatNames.add(seat.seat);
      if (!seat.entryId) {
        emptySeats++;
        continue;
      }
      const entryId = parseInt(String(seat.entryId).replace('e_', ''));
      if (!validEntryIds.has(entryId)) {
        return res.sendError('validation_error', 'Every player must be a checked-in entry in this tournament.');
      }
      entryIds.add(entryId);
    }
  }
  if (tournament.tournament_type === 'running-dummy') {
    if (tables.length === 2 && (emptySeats !== 1 || entryIds.size !== 7)) {
      return res.sendError('validation_error', 'A complete RunningDummy hand must assign all 7 players and leave exactly one dummy seat empty.');
    }
    if (tables.length === 1 && emptySeats > 1) {
      return res.sendError('validation_error', 'A table may have at most one empty dummy seat.');
    }
  } else if (emptySeats > 0) {
    return res.sendError('validation_error', 'All four seats must be assigned for this tournament type.');
  } else if (tournament.tournament_type === 'individual' && entryIds.size !== 4) {
    return res.sendError('validation_error', 'An individual table must assign four different entries.');
  }

  if (req.playerId) {
    const playerEntry = db.prepare(`
      SELECT e.id
      FROM entries e
      JOIN entry_members em ON em.entry_id = e.id
      WHERE e.tournament_id = ? AND e.deleted_at IS NULL AND em.player_id = ?
    `).get(tid, req.playerId);
    if (tournament.tournament_type !== 'simple' && (!playerEntry || !entryIds.has(playerEntry.id))) {
      return res.sendError('forbidden', 'You must assign yourself to the hand before publishing it.', undefined, 403);
    }
  }

  if (tournament.tournament_type === 'simple') {
    const nameOf = db.prepare('SELECT display_name FROM entries WHERE id = ?');
    // One person, one seat: not twice at a table...
    for (const table of tables) {
      const ids = table.seats.filter(s => s.entryId).map(s => parseInt(String(s.entryId).replace('e_', '')));
      const dup = ids.find((id, i) => ids.indexOf(id) !== i);
      if (dup) {
        return res.sendError('validation_error', `${nameOf.get(dup)?.display_name || 'A player'} is chosen for more than one seat at table ${table.tableNumber}.`);
      }
    }
    // ...and not at another table for the same hand
    const elsewhere = db.prepare(`
      SELECT ta.table_number, ts.entry_id FROM table_assignments ta
      JOIN rounds r ON r.id = ta.round_id
      JOIN table_seats ts ON ts.table_assignment_id = ta.id
      WHERE ta.tournament_id = ? AND r.round_number = ? AND ts.entry_id IS NOT NULL
    `).all(tid, handNumber).find(s => !tableNumbers.has(s.table_number) && entryIds.has(s.entry_id));
    if (elsewhere) {
      return res.sendError('validation_error',
        `${nameOf.get(elsewhere.entry_id)?.display_name || 'A player'} is already seated at table ${elsewhere.table_number} for hand ${handNumber}.`);
    }
  }

  if (Math.max(...tableNumbers) > (tournament.number_of_tables || 1)) {
    return res.sendError('validation_error', 'The submitted table number exceeds this tournament\'s configured table count.');
  }

  const createMovement = db.transaction(() => {
    const scoredResultsByTable = new Map();
    const existingRound = db.prepare(
      'SELECT id, status FROM rounds WHERE tournament_id = ? AND round_number = ?'
    ).get(tid, handNumber);
    if (existingRound) {
        if (existingRound.status !== 'scheduled' && existingRound.status !== 'open' &&
          !(req.isDirector && existingRound.status === 'closed') &&
          !(tournament.tournament_type === 'simple' && existingRound.status === 'closed')) {
        throw new Error('This hand has already been started or closed and cannot be reassigned.');
      }
      for (const table of tables) {
        const assignment = db.prepare(
          'SELECT id FROM table_assignments WHERE round_id = ? AND table_number = ?'
        ).get(existingRound.id, table.tableNumber);
        if (assignment) {
          const scored = db.prepare(
            'SELECT id, status FROM board_results WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND status != \'void\''
          ).all(tid, handNumber, table.tableNumber);
          // Players may still fix the seating while the score awaits confirmation
          if (scored.some(result => result.status !== 'pending_confirmation') && !req.isDirector) {
            throw new Error(`Table ${table.tableNumber} already has a confirmed score and cannot be reassigned by a player. Ask the director.`);
          }
          scoredResultsByTable.set(table.tableNumber, scored.map(result => result.id));
          db.prepare('DELETE FROM table_seats WHERE table_assignment_id = ?').run(assignment.id);
          db.prepare('DELETE FROM table_assignments WHERE id = ?').run(assignment.id);
        }
      }
    }

    const roundId = existingRound ? existingRound.id : db.prepare(
      `INSERT INTO rounds (tournament_id, round_number, status)
       VALUES (?, ?, ?)`
    ).run(tid, handNumber, tournament.tournament_type === 'simple' ? 'open' : 'scheduled').lastInsertRowid;
    const assignmentIds = [];
    for (const table of tables) {
      const assignment = db.prepare(`
        INSERT INTO table_assignments
          (tournament_id, round_id, round_number, table_number, board_start, board_end)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(tid, roundId, handNumber, table.tableNumber, boardNumber, boardNumber);
      assignmentIds.push(assignment.lastInsertRowid);
      for (const seat of table.seats) {
        const entryId = seat.entryId ? parseInt(String(seat.entryId).replace('e_', '')) : null;
        const member = entryId ? db.prepare(
          'SELECT player_id FROM entry_members WHERE entry_id = ? AND member_order = 1'
        ).get(entryId) : null;
        db.prepare(
          'INSERT INTO table_seats (table_assignment_id, seat, player_id, entry_id) VALUES (?, ?, ?, ?)'
        ).run(assignment.lastInsertRowid, seat.seat, member?.player_id || null, entryId);
      }
      for (const boardResultId of scoredResultsByTable.get(table.tableNumber) || []) {
        refreshResultMappings(db, boardResultId, assignment.lastInsertRowid);
      }
    }
    return { roundNumber: handNumber, boardNumber, assignmentIds };
  });

  let result;
  try {
    result = createMovement();
  } catch (err) {
    return res.sendError('validation_error', err.message, undefined, 409);
  }
  broadcast(`t_${tid}`, 'movement.published', { handNumber, boardNumber });
  return res.sendData(result, 201);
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
    SELECT e.id, e.display_name, COUNT(DISTINCT br.id) as boards_played,
      SUM(CASE WHEN brem.compass_group = 'EW'
        THEN -COALESCE(br.assigned_ns_score, br.calculated_raw_score)
        ELSE COALESCE(br.assigned_ns_score, br.calculated_raw_score)
      END) as total_score
    FROM entries e
    LEFT JOIN board_result_entry_mappings brem ON brem.entry_id = e.id
    LEFT JOIN board_results br ON br.id = brem.board_result_id
      AND br.tournament_id = ? AND br.status IN ('confirmed', 'adjusted')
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
