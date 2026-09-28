// src/routes/boardResults.js
// Board result entry, confirmation, dispute, edit, and adjustment endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector, requirePlayer, requireAuth } = require('../middleware/auth');
const { calculateRawScore } = require('../services/scoring');
const { recalculateStandings, simPairsComparison } = require('../services/standingsCalculator');
const { autoAdvanceRound } = require('../services/roundLifecycle');
const { broadcast } = require('../realtime/events');

const router = express.Router();

function formatResult(row) {
  return {
    boardResultId: `br_${row.id}`,
    roundNumber: row.round_number,
    tableNumber: row.table_number,
    boardNumber: row.board_number,
    contractLevel: row.contract_level,
    contractStrain: row.contract_strain,
    doubledState: row.doubled_state,
    declarerDirection: row.declarer_direction,
    tricksTaken: row.tricks_taken,
    trickDelta: row.trick_delta,
    calculatedRawScore: row.calculated_raw_score,
    scoreDirection: row.score_direction,
    status: row.status,
    enteredByPlayerId: row.entered_by_player_id ? `pl_${row.entered_by_player_id}` : null,
    confirmedByPlayerId: row.confirmed_by_player_id ? `pl_${row.confirmed_by_player_id}` : null,
    confirmedAt: row.confirmed_at,
    disputeReason: row.dispute_reason,
    assignedNsScore: row.assigned_ns_score,
    assignedEwScore: row.assigned_ew_score,
    adjustmentType: row.adjustment_type,
    adjustmentReason: row.adjustment_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// Hands that have SimPairs commentary, as a Set of board numbers
function commentaryBoards(db, simId) {
  if (!simId) return new Set();
  return new Set(db.prepare(
    "SELECT board_number FROM sim_board_commentary WHERE sim_tournament_id = ? AND commentary_text IS NOT NULL AND commentary_text != ''"
  ).all(simId).map(r => r.board_number));
}

// { commentary: { simPairsId, boardNumber } } when the hand has commentary, else {}
function commentaryLink(simId, boards, boardNumber) {
  return boards.has(Number(boardNumber)) ? { commentary: { simPairsId: `sp_${simId}`, boardNumber: Number(boardNumber) } } : {};
}

// The NS score used for comparison: a director's assigned score wins over the calculated one.
function resultNsScore(result) {
  return result.assignedNsScore !== null && result.assignedNsScore !== undefined
    ? result.assignedNsScore
    : result.calculatedRawScore;
}

// Who played a result, e.g. { NS: 'Randi / Martha', EW: 'Jørgen / Arve', seats: { N: 'e_82', ... } }.
// mySide is set when myEntryId is given and that entry played the hand.
const SEAT_ORDER = { N: 0, S: 1, E: 2, W: 3 };
function resultSides(db, boardResultId, myEntryId = null) {
  const rows = db.prepare(`
    SELECT brem.seat, brem.entry_id, brem.compass_group, COALESCE(e.display_name, p.full_name) AS name
    FROM board_result_entry_mappings brem
    LEFT JOIN entries e ON e.id = brem.entry_id
    LEFT JOIN entry_members em ON em.entry_id = e.id AND em.member_order = 1
    LEFT JOIN players p ON p.id = em.player_id
    WHERE brem.board_result_id = ?
  `).all(boardResultId).sort((a, b) => SEAT_ORDER[a.seat] - SEAT_ORDER[b.seat]);
  const names = group => [...new Set(rows.filter(r => r.compass_group === group).map(r => r.name))].join(' / ') || null;
  const seats = Object.fromEntries(rows.map(r => [r.seat, `e_${r.entry_id}`]));
  const mySide = myEntryId ? rows.find(r => r.entry_id === myEntryId)?.compass_group || null : null;
  return { NS: names('NS'), EW: names('EW'), seats, mySide };
}

// Create entry mappings for a board result based on who is seated at the table that round.
function createEntryMappings(db, boardResultId, tournamentId, roundNumber, tableNumber) {
  const assignment = db.prepare(`
    SELECT ta.id FROM table_assignments ta
    JOIN rounds r ON r.id = ta.round_id
    WHERE ta.tournament_id = ? AND r.round_number = ? AND ta.table_number = ?
    LIMIT 1
  `).get(tournamentId, roundNumber, tableNumber);

  if (!assignment) return [];

  const seats = db.prepare(
    'SELECT * FROM table_seats WHERE table_assignment_id = ?'
  ).all(assignment.id);

  const insertMapping = db.prepare(`
    INSERT INTO board_result_entry_mappings (board_result_id, entry_id, seat, compass_group, score_direction)
    VALUES (?, ?, ?, ?, ?)
  `);

  const mappings = [];
  for (const seat of seats) {
    if (!seat.entry_id) continue;
    const compassGroup = (seat.seat === 'N' || seat.seat === 'S') ? 'NS' : 'EW';
    const scoreDirection = compassGroup;
    insertMapping.run(boardResultId, seat.entry_id, seat.seat, compassGroup, scoreDirection);
    mappings.push({
      entryId: `e_${seat.entry_id}`,
      seat: seat.seat,
      compassGroup,
      scoreDirection
    });
  }
  return mappings;
}

// POST /tournaments/:tournamentId/board-results
router.post('/:tournamentId/board-results', requireAuth, function enterBoardResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const {
    roundNumber, tableNumber, boardNumber,
    contractLevel, contractStrain, doubledState,
    declarerDirection, trickDelta, tricksTaken, passedOut
  } = req.body;

  if (!boardNumber) {
    return res.sendError('validation_error', 'boardNumber is required.');
  }
  if (!passedOut && (contractLevel || contractStrain || declarerDirection) &&
      !(contractLevel && contractStrain && declarerDirection)) {
    return res.sendError('validation_error', 'Select level, suit, and declarer for the contract.');
  }

  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) {
    return res.sendError('not_found', 'Tournament not found.', undefined, 404);
  }

  let resolvedRoundNumber = roundNumber;
  let resolvedTableNumber = tableNumber;

  // For RunningDummy: if round/table not provided, find them by boardNumber
  if (tournament.tournament_type === 'running-dummy' && (!roundNumber || !tableNumber)) {
    if (!req.playerId) {
      return res.sendError('validation_error', 'For flexible board entry, you must be a player (not director).', undefined, 400);
    }
    // Find which round/table has this boardNumber that the player is seated at
    const boardAssignment = db.prepare(`
      SELECT DISTINCT r.round_number, ta.table_number
      FROM table_assignments ta
      JOIN rounds r ON r.id = ta.round_id
      JOIN table_seats ts ON ts.table_assignment_id = ta.id
      WHERE ta.tournament_id = ? AND ta.board_start <= ? AND ta.board_end >= ?
        AND ts.player_id = ?
      LIMIT 1
    `).get(tid, boardNumber, boardNumber, req.playerId);

    if (!boardAssignment) {
      return res.sendError('forbidden', `You were not seated for board ${boardNumber}.`, { boardNumber }, 403);
    }
    resolvedRoundNumber = boardAssignment.round_number;
    resolvedTableNumber = boardAssignment.table_number;
  } else if (!roundNumber || !tableNumber) {
    return res.sendError('validation_error', 'For non-RunningDummy tournaments, roundNumber and tableNumber are required.');
  }

  // If player is submitting, verify they are seated at this table in this round
  if (req.playerId && tournament.tournament_type !== 'simple') {
    const seatCheck = db.prepare(`
      SELECT ts.id FROM table_seats ts
      JOIN table_assignments ta ON ta.id = ts.table_assignment_id
      JOIN rounds r ON r.id = ta.round_id
      WHERE ts.player_id = ? AND ta.tournament_id = ? AND r.round_number = ? AND ta.table_number = ?
    `).get(req.playerId, tid, resolvedRoundNumber, resolvedTableNumber);
    if (!seatCheck) {
      return res.sendError('forbidden', 'You are not seated at this table in this round.', { roundNumber: resolvedRoundNumber, tableNumber: resolvedTableNumber }, 403);
    }
  }

  // Simple tournaments: the seating for this exact hand must be saved first,
  // otherwise the score would be credited to an earlier hand's players.
  if (tournament.tournament_type === 'simple') {
    const seating = db.prepare(`
      SELECT ta.id FROM table_assignments ta
      JOIN rounds r ON r.id = ta.round_id
      WHERE ta.tournament_id = ? AND r.round_number = ? AND ta.table_number = ?
        AND ta.board_start <= ? AND ta.board_end >= ?
    `).get(tid, resolvedRoundNumber, resolvedTableNumber, boardNumber, boardNumber);
    if (!seating) {
      return res.sendError('validation_error', `Save the table seating for hand ${boardNumber} before entering its score.`, { boardNumber }, 400);
    }
    const duplicate = db.prepare(`
      SELECT id FROM board_results
      WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ? AND status != 'void'
    `).get(tid, resolvedRoundNumber, resolvedTableNumber, boardNumber);
    if (duplicate) {
      return res.sendError('validation_error', `Table ${resolvedTableNumber} already has a score for hand ${boardNumber}. Use Edit to change it.`, { boardResultId: `br_${duplicate.id}` }, 409);
    }
  }

  const isPassedOut = !!passedOut;
  const doubled = isPassedOut ? 'undoubled' : (doubledState || 'undoubled');
  let rawScore = isPassedOut ? 0 : null;
  let scoreDir = null;
  const resolvedTrickDelta = !isPassedOut && contractLevel && tricksTaken !== undefined
    ? tricksTaken - (contractLevel + 6)
    : trickDelta;
  if (!isPassedOut && contractLevel && contractStrain && declarerDirection && resolvedTrickDelta !== undefined && resolvedTrickDelta !== null) {
    rawScore = calculateRawScore(contractLevel, contractStrain, doubled, declarerDirection, resolvedTrickDelta, boardNumber);
    scoreDir = (['N', 'S'].includes(declarerDirection)) ? 'NS' : 'EW';
  }

  const enteredBy = req.playerId || null;
  const needsConfirmation = tournament && tournament.confirmation_required;
  const completeResult = isPassedOut || (contractLevel && contractStrain && declarerDirection && tricksTaken !== undefined);
  // Passed-out boards are always auto-confirmed (no contract to dispute)
  const initialStatus = (tournament.tournament_type === 'simple' && !completeResult)
    ? 'pending_confirmation'
    : ((isPassedOut || req.isDirector || !needsConfirmation) ? 'confirmed' : 'pending_confirmation');

  const submit = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO board_results
        (tournament_id, round_number, table_number, board_number,
         contract_level, contract_strain, doubled_state, declarer_direction,
        tricks_taken, trick_delta, calculated_raw_score, score_direction, status, entered_by_player_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tid, resolvedRoundNumber, resolvedTableNumber, boardNumber,
      isPassedOut ? null : (contractLevel || null),
      isPassedOut ? 'P' : (contractStrain || null),
      doubled,
      isPassedOut ? null : (declarerDirection || null),
      isPassedOut ? null : (tricksTaken !== undefined ? tricksTaken : null),
      isPassedOut ? null : (trickDelta !== undefined ? trickDelta : null),
      rawScore, scoreDir,
      initialStatus, enteredBy
    );

    const brId = result.lastInsertRowid;
    const mappings = createEntryMappings(db, brId, tid, resolvedRoundNumber, resolvedTableNumber);

    return { brId, mappings };
  });

  const { brId, mappings } = submit();

  // Recalculate standings if confirmed immediately
  if (initialStatus === 'confirmed') {
    try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }
    broadcast(`t_${tid}`, 'standings.updated', { roundNumber: resolvedRoundNumber, isProvisional: true });
  }

  broadcast(`t_${tid}`, 'board_result.entered', { tournamentId: `t_${tid}`, roundNumber: resolvedRoundNumber, tableNumber: resolvedTableNumber, boardNumber });

  const eventType = initialStatus === 'pending_confirmation' ? 'board_result.confirmation_requested' : 'board_result.confirmed';
  broadcast(`t_${tid}`, eventType, { boardResultId: `br_${brId}`, roundNumber, tableNumber, boardNumber });
  const roundTransition = initialStatus === 'confirmed'
    ? autoAdvanceRound(db, tid, resolvedRoundNumber)
    : null;

  return res.sendData({
    boardResultId: `br_${brId}`,
    roundNumber,
    tableNumber,
    boardNumber,
    calculatedRawScore: rawScore,
    status: initialStatus,
    roundTransition,
    scoreDirection: scoreDir,
    affectedEntries: mappings.map(m => ({ entryId: m.entryId, seat: m.seat, compassGroup: m.compassGroup }))
  }, 201);
});

// GET /tournaments/:tournamentId/board-results
router.get('/:tournamentId/board-results', function listBoardResults(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { roundNumber, tableNumber, boardNumber, status, entryId, playerId } = req.query;

  let query = 'SELECT DISTINCT br.* FROM board_results br';
  const params = [tid];
  const joins = [];
  const wheres = ['br.tournament_id = ?'];

  if (entryId) {
    joins.push('JOIN board_result_entry_mappings brem ON brem.board_result_id = br.id');
    wheres.push('brem.entry_id = ?');
    params.splice(0, 0); // keep tid first
    params.push(parseInt(entryId.replace('e_', '')));
  }
  if (playerId) {
    joins.push('JOIN board_result_entry_mappings brem2 ON brem2.board_result_id = br.id');
    joins.push('JOIN entry_members em ON em.entry_id = brem2.entry_id');
    wheres.push('em.player_id = ?');
    params.push(parseInt(playerId.replace('pl_', '')));
  }

  if (roundNumber) { wheres.push('br.round_number = ?'); params.push(parseInt(roundNumber)); }
  if (tableNumber) { wheres.push('br.table_number = ?'); params.push(parseInt(tableNumber)); }
  if (boardNumber) { wheres.push('br.board_number = ?'); params.push(parseInt(boardNumber)); }
  if (status) { wheres.push('br.status = ?'); params.push(status); }

  const fullQuery = `SELECT DISTINCT br.* FROM board_results br ${joins.join(' ')} WHERE ${wheres.join(' AND ')} ORDER BY br.round_number, br.table_number, br.board_number`;

  // Rebuild params in correct order
  const orderedParams = [tid];
  if (entryId) orderedParams.push(parseInt(entryId.replace('e_', '')));
  if (playerId) orderedParams.push(parseInt(playerId.replace('pl_', '')));
  if (roundNumber) orderedParams.push(parseInt(roundNumber));
  if (tableNumber) orderedParams.push(parseInt(tableNumber));
  if (boardNumber) orderedParams.push(parseInt(boardNumber));
  if (status) orderedParams.push(status);

  const rows = db.prepare(fullQuery).all(...orderedParams);
  const simId = db.prepare('SELECT sim_pairs_tournament_id FROM tournaments WHERE id = ?').get(tid)?.sim_pairs_tournament_id;
  const withCommentary = commentaryBoards(db, simId);
  return res.sendData(rows.map(row => {
    const { NS, EW } = resultSides(db, row.id);
    const result = { ...formatResult(row), sides: { NS, EW }, ...commentaryLink(simId, withCommentary, row.board_number) };
    const simPairs = simPairsComparison(db, simId, result.boardNumber, resultNsScore(result));
    return simPairs ? { ...result, simPairs } : result;
  }));
});

// GET /tournaments/:tournamentId/board-results/:boardResultId
router.get('/:tournamentId/board-results/:boardResultId', function getBoardResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);

  const mappings = db.prepare(`
    SELECT brem.*, e.display_name FROM board_result_entry_mappings brem
    LEFT JOIN entries e ON e.id = brem.entry_id
    WHERE brem.board_result_id = ?
  `).all(brid);

  const data = {
    ...formatResult(row),
    entryMappings: mappings.map(m => ({
      entryId: `e_${m.entry_id}`,
      seat: m.seat,
      compassGroup: m.compass_group,
      scoreDirection: m.score_direction
    }))
  };
  return res.sendData(data);
});

// PATCH /tournaments/:tournamentId/board-results/:boardResultId
router.patch('/:tournamentId/board-results/:boardResultId', requireAuth, function editBoardResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);

  if (!req.isDirector) {
    const canEdit = row.status === 'pending_confirmation' ||
      (row.entered_by_player_id === req.playerId && row.trick_delta === null && req.body.trickDelta !== undefined);
    if (!canEdit) {
      return res.sendError('forbidden', 'You can only edit pending results or add tricks to your own entries.', undefined, 403);
    }
  }

  const fieldMap = {
    contractLevel: 'contract_level',
    contractStrain: 'contract_strain',
    doubledState: 'doubled_state',
    declarerDirection: 'declarer_direction',
    tricksTaken: 'tricks_taken',
    trickDelta: 'trick_delta'
  };

  if (req.body.passedOut) {
    db.prepare(`
      UPDATE board_results
      SET contract_level = NULL, contract_strain = 'P', doubled_state = 'undoubled',
          declarer_direction = NULL, tricks_taken = NULL, trick_delta = NULL,
          calculated_raw_score = 0, score_direction = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(brid);
  } else {
    const sets = ["updated_at = datetime('now')"];
    const values = [];
    for (const [key, col] of Object.entries(fieldMap)) {
      if (req.body[key] !== undefined) {
        sets.push(`${col} = ?`);
        values.push(req.body[key]);
      }
    }
    // Editing a contract clears the doubled state unless it is resent
    if (req.body.contractLevel !== undefined && req.body.doubledState === undefined) {
      sets.push('doubled_state = ?');
      values.push('undoubled');
    }

    values.push(brid);
    db.prepare(`UPDATE board_results SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  // Recalculate raw score if contract fields changed
  const updated = db.prepare('SELECT * FROM board_results WHERE id = ?').get(brid);
  if (updated.contract_level && updated.contract_strain && updated.declarer_direction &&
      (updated.tricks_taken !== null || updated.trick_delta !== null)) {
    const updatedTrickDelta = updated.tricks_taken !== null
      ? updated.tricks_taken - (updated.contract_level + 6)
      : updated.trick_delta;
    const newScore = calculateRawScore(
      updated.contract_level, updated.contract_strain,
      updated.doubled_state || 'undoubled', updated.declarer_direction, updatedTrickDelta,
      updated.board_number
    );
    const scoreDir = ['N', 'S'].includes(updated.declarer_direction) ? 'NS' : 'EW';
    db.prepare('UPDATE board_results SET trick_delta = ?, calculated_raw_score = ?, score_direction = ? WHERE id = ?')
      .run(updatedTrickDelta, newScore, scoreDir, brid);
  }

  const final = db.prepare('SELECT * FROM board_results WHERE id = ?').get(brid);
  if (final.status === 'confirmed' || final.status === 'adjusted') {
    try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }
    broadcast(`t_${tid}`, 'standings.updated', { roundNumber: final.round_number, isProvisional: true });
  }
  broadcast(`t_${tid}`, 'board_result.entered', {
    tournamentId: `t_${tid}`, roundNumber: final.round_number, tableNumber: final.table_number, boardNumber: final.board_number
  });
  return res.sendData(formatResult(final));
});

// DELETE /tournaments/:tournamentId/board-results/:boardResultId
router.delete('/:tournamentId/board-results/:boardResultId', requireDirector, function deleteBoardResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);

  db.transaction(() => {
    db.prepare('DELETE FROM board_result_entry_mappings WHERE board_result_id = ?').run(brid);
    db.prepare('DELETE FROM board_results WHERE id = ?').run(brid);
    db.prepare(
      'INSERT INTO audit_log (tournament_id, action, entity_type, entity_id, data) VALUES (?, ?, ?, ?, ?)'
    ).run(tid, 'director_delete', 'board_result', brid, JSON.stringify({ roundNumber: row.round_number, tableNumber: row.table_number, boardNumber: row.board_number }));
  })();

  try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }
  broadcast(`t_${tid}`, 'board_result.deleted', { boardResultId: `br_${brid}` });
  broadcast(`t_${tid}`, 'standings.updated', { roundNumber: row.round_number, isProvisional: false });
  return res.sendData({ boardResultId: `br_${brid}`, deleted: true });
});

// POST /tournaments/:tournamentId/board-results/:boardResultId/confirm
router.post('/:tournamentId/board-results/:boardResultId/confirm', requireAuth, function confirmResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);
  if (req.playerId && req.tournamentId !== tid) {
    return res.sendError('forbidden', 'This player session does not belong to the tournament.', undefined, 403);
  }

  if (row.status !== 'pending_confirmation' && !req.isDirector) {
    return res.sendError('validation_error', `Result is in status "${row.status}" and cannot be confirmed.`);
  }
  if (row.status === 'pending_confirmation' && req.playerId) {
    const incomplete = row.contract_level === null || row.contract_strain === null ||
      row.declarer_direction === null || row.tricks_taken === null;
    if (incomplete) {
      return res.sendError('validation_error', 'Complete the seating, contract, and tricks before confirming this hand.');
    }
  }

  const confirmedAt = new Date().toISOString();
  db.prepare(`
    UPDATE board_results
    SET status = 'confirmed', confirmed_by_player_id = ?, confirmed_at = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(req.playerId || null, confirmedAt, brid);

  try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }

  broadcast(`t_${tid}`, 'board_result.confirmed', { boardResultId: `br_${brid}` });
  broadcast(`t_${tid}`, 'standings.updated', { roundNumber: row.round_number, isProvisional: true });
  const roundTransition = autoAdvanceRound(db, tid, row.round_number);

  return res.sendData({
    boardResultId: `br_${brid}`,
    status: 'confirmed',
    confirmedByPlayerId: req.playerId ? `pl_${req.playerId}` : null,
    confirmedAt,
    roundTransition
  });
});

// POST /tournaments/:tournamentId/board-results/:boardResultId/dispute
router.post('/:tournamentId/board-results/:boardResultId/dispute', requireAuth, function disputeResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);

  const { reason } = req.body;
  db.prepare(`
    UPDATE board_results SET status = 'disputed', dispute_reason = ?, updated_at = datetime('now') WHERE id = ?
  `).run(reason || null, brid);

  broadcast(`t_${tid}`, 'board_result.disputed', { boardResultId: `br_${brid}` });
  return res.sendData({ boardResultId: `br_${brid}`, status: 'disputed' });
});

// GET /tournaments/:tournamentId/my-board-results
router.get('/:tournamentId/my-board-results', requirePlayer, function myBoardResults(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const entry = db.prepare(`
    SELECT e.id FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE em.player_id = ? AND e.tournament_id = ? AND e.deleted_at IS NULL
    LIMIT 1
  `).get(req.playerId, tid);

  if (!entry) return res.sendData([]);

  const sides = boardResultId => resultSides(db, boardResultId, entry.id);

  const tournament = db.prepare('SELECT tournament_type, sim_pairs_tournament_id FROM tournaments WHERE id = ?').get(tid);
  // SimPairs: matchpoints and percentage for this hand, seen from the player's side
  const withCommentary = commentaryBoards(db, tournament?.sim_pairs_tournament_id);
  const withSimPairs = (result, mySide) => {
    Object.assign(result, commentaryLink(tournament?.sim_pairs_tournament_id, withCommentary, result.boardNumber));
    const simPairs = simPairsComparison(db, tournament?.sim_pairs_tournament_id, result.boardNumber, resultNsScore(result));
    if (!simPairs) return result;
    const mine = mySide === 'EW'
      ? { matchpoints: simPairs.ewMatchpoints, percentage: simPairs.ewPercentage }
      : mySide === 'NS' ? { matchpoints: simPairs.nsMatchpoints, percentage: simPairs.nsPercentage } : null;
    return { ...result, simPairs: { ...simPairs, mySide, mine } };
  };

  if (tournament?.tournament_type === 'simple') {
    const results = db.prepare(
      'SELECT * FROM board_results WHERE tournament_id = ? AND status != \'void\' ORDER BY round_number, board_number, table_number'
    ).all(tid);
    return res.sendData(results.map(r => {
      const s = sides(r.id);
      return withSimPairs({ ...formatResult(r), sides: s }, s.mySide);
    }));
  }

  const results = db.prepare(`
    SELECT br.*, brem.seat, brem.compass_group, brem.score_direction
    FROM board_result_entry_mappings brem
    JOIN board_results br ON br.id = brem.board_result_id
    WHERE brem.entry_id = ? AND br.tournament_id = ?
    ORDER BY br.round_number, br.board_number
  `).all(entry.id, tid);

  return res.sendData(results.map(r => withSimPairs({
    ...formatResult(r),
    seat: r.seat,
    compassGroup: r.compass_group,
    sides: sides(r.id)
  }, r.compass_group)));
});

module.exports = router;
