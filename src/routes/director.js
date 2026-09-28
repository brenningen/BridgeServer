// src/routes/director.js
// Director-only endpoints: dashboard, missing scores, disputes, score overrides, entry moves, messages.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { recalculateStandings } = require('../services/standingsCalculator');
const { autoAdvanceRound } = require('../services/roundLifecycle');
const { calculateRawScore } = require('../services/scoring');
const { broadcast } = require('../realtime/events');

const router = express.Router();

// GET /tournaments/:tournamentId/director/dashboard
router.get('/:tournamentId/director/dashboard', requireDirector, function getDashboard(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const currentRound = db.prepare(
    "SELECT * FROM rounds WHERE tournament_id = ? AND status = 'open' ORDER BY round_number DESC LIMIT 1"
  ).get(tid);

  const roundNumber = currentRound ? currentRound.round_number : null;
  const tablesOpen = roundNumber ? db.prepare(
    'SELECT COUNT(DISTINCT table_number) as c FROM table_assignments ta JOIN rounds r ON r.id = ta.round_id WHERE ta.tournament_id = ? AND r.round_number = ?'
  ).get(tid, roundNumber).c : 0;

  // Missing scores = tables with no board results for boards in this round
  let missingScores = 0;
  if (roundNumber) {
    const assignments = db.prepare(
      'SELECT ta.board_start, ta.board_end, ta.table_number FROM table_assignments ta JOIN rounds r ON r.id = ta.round_id WHERE ta.tournament_id = ? AND r.round_number = ?'
    ).all(tid, roundNumber);

    for (const ta of assignments) {
      for (let b = ta.board_start; b <= ta.board_end; b++) {
        const existing = db.prepare(
          "SELECT id FROM board_results WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ? AND status != 'void'"
        ).get(tid, roundNumber, ta.table_number, b);
        if (!existing) missingScores++;
      }
    }
  }

  const pendingConfirmations = db.prepare(
    "SELECT COUNT(*) as c FROM board_results WHERE tournament_id = ? AND status = 'pending_confirmation'"
  ).get(tid).c;

  const disputedResults = db.prepare(
    "SELECT COUNT(*) as c FROM board_results WHERE tournament_id = ? AND status = 'disputed'"
  ).get(tid).c;

  const checkedInEntries = db.prepare(
    "SELECT COUNT(*) as c FROM entries WHERE tournament_id = ? AND check_in_status = 'checked_in' AND deleted_at IS NULL"
  ).get(tid).c;

  const activeEntries = db.prepare(
    "SELECT COUNT(*) as c FROM entries WHERE tournament_id = ? AND deleted_at IS NULL"
  ).get(tid).c;

  return res.sendData({
    tournamentStatus: tournament.status,
    currentRound: roundNumber,
    roundStatus: currentRound ? currentRound.status : null,
    tablesOpen,
    missingScores,
    pendingConfirmations,
    disputedResults,
    checkedInEntries,
    activeEntries
  });
});

// GET /tournaments/:tournamentId/director/missing-scores
router.get('/:tournamentId/director/missing-scores', requireDirector, function getMissingScores(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { roundNumber } = req.query;

  const roundsQuery = roundNumber
    ? db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').all(tid, parseInt(roundNumber))
    : db.prepare("SELECT * FROM rounds WHERE tournament_id = ? AND status = 'open'").all(tid);

  const missing = [];
  for (const round of roundsQuery) {
    const assignments = db.prepare(
      'SELECT * FROM table_assignments WHERE round_id = ? ORDER BY table_number'
    ).all(round.id);

    for (const ta of assignments) {
      for (let b = ta.board_start; b <= ta.board_end; b++) {
        const existing = db.prepare(
          "SELECT id FROM board_results WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ? AND status != 'void'"
        ).get(tid, round.round_number, ta.table_number, b);
        if (!existing) {
          missing.push({
            roundNumber: round.round_number,
            tableNumber: ta.table_number,
            boardNumber: b
          });
        }
      }
    }
  }

  return res.sendData(missing);
});

// GET /tournaments/:tournamentId/director/disputes
router.get('/:tournamentId/director/disputes', requireDirector, function getDisputes(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const rows = db.prepare(
    "SELECT * FROM board_results WHERE tournament_id = ? AND status = 'disputed' ORDER BY created_at DESC"
  ).all(tid);

  return res.sendData(rows.map(r => ({
    boardResultId: `br_${r.id}`,
    roundNumber: r.round_number,
    tableNumber: r.table_number,
    boardNumber: r.board_number,
    disputeReason: r.dispute_reason,
    enteredByPlayerId: r.entered_by_player_id ? `pl_${r.entered_by_player_id}` : null,
    createdAt: r.created_at
  })));
});

// POST /tournaments/:tournamentId/director/board-results/:boardResultId/override
router.post('/:tournamentId/director/board-results/:boardResultId/override', requireDirector, function overrideResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const { status, adjustmentType, assignedNsScore, assignedEwScore, reason } = req.body;

  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);

  const newStatus = status || 'adjusted';
  db.prepare(`
    UPDATE board_results
    SET status = ?, adjustment_type = ?, assigned_ns_score = ?, assigned_ew_score = ?,
        adjustment_reason = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(newStatus, adjustmentType || null,
    assignedNsScore !== undefined ? assignedNsScore : null,
    assignedEwScore !== undefined ? assignedEwScore : null,
    reason || null, brid);

  db.prepare(
    'INSERT INTO audit_log (tournament_id, action, entity_type, entity_id, data) VALUES (?, ?, ?, ?, ?)'
  ).run(tid, 'director_override', 'board_result', brid, JSON.stringify({ status: newStatus, adjustmentType, reason }));

  try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }

  broadcast(`t_${tid}`, 'board_result.adjusted', { boardResultId: `br_${brid}` });
  broadcast(`t_${tid}`, 'standings.updated', { roundNumber: row.round_number, isProvisional: false });
  const roundTransition = autoAdvanceRound(db, tid, row.round_number);

  return res.sendData({ boardResultId: `br_${brid}`, status: newStatus, roundTransition });
});

// PUT /tournaments/:tournamentId/director/board-results/:boardResultId
// Director edit of a result: who sat where, the contract, and tricks taken.
router.put('/:tournamentId/director/board-results/:boardResultId', requireDirector, function editResult(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const brid = parseInt(req.params.boardResultId.replace('br_', ''));
  const { seats, passedOut, contractLevel, contractStrain, doubledState, declarerDirection, tricksTaken, tableNumber, adjustment } = req.body;

  const row = db.prepare('SELECT * FROM board_results WHERE id = ? AND tournament_id = ?').get(brid, tid);
  if (!row) return res.sendError('not_found', 'Board result not found.', undefined, 404);
  const tournament = db.prepare('SELECT tournament_type, number_of_tables FROM tournaments WHERE id = ?').get(tid);

  // Validate the table (a result can be moved to the table that actually played it)
  let newTable = row.table_number;
  if (tableNumber !== undefined && tableNumber !== null && tableNumber !== '') {
    newTable = parseInt(tableNumber);
    const maxTables = tournament.number_of_tables || 1;
    if (!(newTable >= 1 && newTable <= maxTables)) {
      return res.sendError('validation_error', `Table must be between 1 and ${maxTables}.`);
    }
    if (newTable !== row.table_number && db.prepare(`
      SELECT id FROM board_results
      WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ? AND status != 'void' AND id != ?
    `).get(tid, row.round_number, newTable, row.board_number, brid)) {
      return res.sendError('validation_error', `Table ${newTable} already has a result for hand ${row.board_number}.`);
    }
  }
  const assignmentFor = table => db.prepare(`
    SELECT id, board_start, board_end FROM table_assignments
    WHERE tournament_id = ? AND round_number = ? AND table_number = ?
  `).get(tid, row.round_number, table);
  const onlyThisHand = a => a && a.board_start === row.board_number && a.board_end === row.board_number;

  // Validate seating
  let seatRows = null;
  if (seats !== undefined) {
    if (!Array.isArray(seats)) return res.sendError('validation_error', 'seats must be an array.');
    const validEntries = new Set(db.prepare(
      'SELECT id FROM entries WHERE tournament_id = ? AND deleted_at IS NULL'
    ).all(tid).map(e => e.id));
    const seen = new Set();
    seatRows = [];
    for (const s of seats) {
      if (!['N', 'S', 'E', 'W'].includes(s.seat) || seen.has(s.seat)) {
        return res.sendError('validation_error', 'Each seat must be one of N, S, E, W and appear only once.');
      }
      seen.add(s.seat);
      const entryId = s.entryId ? parseInt(String(s.entryId).replace('e_', '')) : null;
      if (entryId !== null && !validEntries.has(entryId)) {
        return res.sendError('validation_error', `Seat ${s.seat}: entry is not part of this tournament.`);
      }
      seatRows.push({ seat: s.seat, entryId });
    }
    if (tournament.tournament_type === 'simple') {
      const nameOf = id => db.prepare('SELECT display_name FROM entries WHERE id = ?').get(id)?.display_name || 'A player';
      const ids = seatRows.filter(s => s.entryId).map(s => s.entryId);
      const dup = ids.find((id, i) => ids.indexOf(id) !== i);
      if (dup) return res.sendError('validation_error', `${nameOf(dup)} is chosen for more than one seat.`);
      // Not at another table in the same hand (the old table's seating moves with this result)
      const movingOldSeating = newTable !== row.table_number && onlyThisHand(assignmentFor(row.table_number));
      const elsewhere = db.prepare(`
        SELECT ta.table_number, ts.entry_id FROM table_assignments ta
        JOIN table_seats ts ON ts.table_assignment_id = ta.id
        WHERE ta.tournament_id = ? AND ta.round_number = ? AND ts.entry_id IS NOT NULL
      `).all(tid, row.round_number).find(s => s.table_number !== newTable &&
        !(movingOldSeating && s.table_number === row.table_number) && ids.includes(s.entry_id));
      if (elsewhere) {
        return res.sendError('validation_error', `${nameOf(elsewhere.entry_id)} is already seated at table ${elsewhere.table_number} for hand ${row.board_number}.`);
      }
    }
  }

  // Validate contract
  let contract;
  if (passedOut) {
    contract = { level: null, strain: 'P', doubled: 'undoubled', declarer: null, tricks: null, delta: null, raw: 0, dir: null };
  } else {
    const level = parseInt(contractLevel);
    const tricks = parseInt(tricksTaken);
    const doubled = doubledState || 'undoubled';
    if (!(level >= 1 && level <= 7)) return res.sendError('validation_error', 'Contract level must be 1–7.');
    if (!['S', 'H', 'D', 'C', 'N'].includes(contractStrain)) return res.sendError('validation_error', 'Choose a suit or NT.');
    if (!['N', 'S', 'E', 'W'].includes(declarerDirection)) return res.sendError('validation_error', 'Choose a declarer.');
    if (!['undoubled', 'doubled', 'redoubled'].includes(doubled)) return res.sendError('validation_error', 'Invalid doubled state.');
    if (!(tricks >= 0 && tricks <= 13)) return res.sendError('validation_error', 'Tricks taken must be 0–13.');
    const delta = tricks - (level + 6);
    contract = {
      level, strain: contractStrain, doubled, declarer: declarerDirection, tricks, delta,
      raw: calculateRawScore(level, contractStrain, doubled, declarerDirection, delta, row.board_number),
      dir: ['N', 'S'].includes(declarerDirection) ? 'NS' : 'EW'
    };
  }

  // Director adjustment: { nsScore, reason } assigns a score instead of the played one; null removes it.
  let adjustedNs;
  if (adjustment) {
    adjustedNs = parseInt(adjustment.nsScore, 10);
    if (Number.isNaN(adjustedNs)) return res.sendError('validation_error', 'The adjusted score must be a whole number.');
  }

  // Only a changed contract or trick count replaces the result (and any adjustment);
  // moving it to another table or changing who played keeps its status.
  const contractChanged = contract.level !== row.contract_level || contract.strain !== row.contract_strain ||
    contract.doubled !== (row.doubled_state || 'undoubled') || contract.declarer !== row.declarer_direction ||
    contract.tricks !== row.tricks_taken;

  db.transaction(() => {
    if (contractChanged) {
      db.prepare(`
        UPDATE board_results
        SET contract_level = ?, contract_strain = ?, doubled_state = ?, declarer_direction = ?,
            tricks_taken = ?, trick_delta = ?, calculated_raw_score = ?, score_direction = ?,
            status = 'confirmed', confirmed_at = COALESCE(confirmed_at, datetime('now')),
            assigned_ns_score = NULL, assigned_ew_score = NULL, adjustment_type = NULL, adjustment_reason = NULL,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(contract.level, contract.strain, contract.doubled, contract.declarer,
        contract.tricks, contract.delta, contract.raw, contract.dir, brid);
    }
    db.prepare("UPDATE board_results SET table_number = ?, updated_at = datetime('now') WHERE id = ?").run(newTable, brid);
    if (adjustment) {
      db.prepare(`
        UPDATE board_results
        SET status = 'adjusted', adjustment_type = 'director_ruling', assigned_ns_score = ?, assigned_ew_score = ?,
            adjustment_reason = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(adjustedNs, -adjustedNs, adjustment.reason || null, brid);
    } else if (adjustment === null && row.status === 'adjusted' && row.assigned_ns_score !== null) {
      db.prepare(`
        UPDATE board_results
        SET status = 'confirmed', adjustment_type = NULL, assigned_ns_score = NULL, assigned_ew_score = NULL,
            adjustment_reason = NULL, updated_at = datetime('now')
        WHERE id = ?
      `).run(brid);
    }

    // Moved to another table: take this hand's seating along
    if (newTable !== row.table_number) {
      const oldA = assignmentFor(row.table_number);
      const newA = assignmentFor(newTable);
      if (onlyThisHand(oldA) && !newA) {
        db.prepare('UPDATE table_assignments SET table_number = ? WHERE id = ?').run(newTable, oldA.id);
      } else {
        if (onlyThisHand(oldA)) {
          db.prepare('DELETE FROM table_seats WHERE table_assignment_id = ?').run(oldA.id);
          db.prepare('DELETE FROM table_assignments WHERE id = ?').run(oldA.id);
        }
        if (!newA) {
          const round = db.prepare('SELECT id FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, row.round_number);
          if (round) {
            db.prepare(`
              INSERT INTO table_assignments (tournament_id, round_id, round_number, table_number, board_start, board_end)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(tid, round.id, row.round_number, newTable, row.board_number, row.board_number);
          }
        }
      }
      // Without new seats, keep the players the result already had
      if (!seatRows) {
        seatRows = db.prepare('SELECT seat, entry_id FROM board_result_entry_mappings WHERE board_result_id = ?')
          .all(brid).map(m => ({ seat: m.seat, entryId: m.entry_id }));
      }
    }

    if (seatRows) {
      // Re-map who gets the score (one mapping per entry and side)
      db.prepare('DELETE FROM board_result_entry_mappings WHERE board_result_id = ?').run(brid);
      const insertMapping = db.prepare(`
        INSERT INTO board_result_entry_mappings (board_result_id, entry_id, seat, compass_group, score_direction)
        VALUES (?, ?, ?, ?, ?)
      `);
      const mapped = new Set();
      for (const s of seatRows) {
        if (!s.entryId) continue;
        const side = s.seat === 'N' || s.seat === 'S' ? 'NS' : 'EW';
        if (mapped.has(`${s.entryId}:${side}`)) continue;
        mapped.add(`${s.entryId}:${side}`);
        insertMapping.run(brid, s.entryId, s.seat, side, side);
      }

      // If the table played only this hand, keep the table seating in sync too
      const assignment = assignmentFor(newTable);
      if (onlyThisHand(assignment)) {
        const memberOf = db.prepare('SELECT player_id FROM entry_members WHERE entry_id = ? AND member_order = 1');
        db.prepare('DELETE FROM table_seats WHERE table_assignment_id = ?').run(assignment.id);
        const insertSeat = db.prepare('INSERT INTO table_seats (table_assignment_id, seat, player_id, entry_id) VALUES (?, ?, ?, ?)');
        for (const s of seatRows) {
          insertSeat.run(assignment.id, s.seat, s.entryId ? (memberOf.get(s.entryId)?.player_id || null) : null, s.entryId);
        }
      }
    }

    db.prepare(
      'INSERT INTO audit_log (tournament_id, action, entity_type, entity_id, data) VALUES (?, ?, ?, ?, ?)'
    ).run(tid, 'director_edit', 'board_result', brid, JSON.stringify({ before: row, seats: seatRows, contract }));
  })();

  try { recalculateStandings(tid); } catch (e) { /* non-fatal */ }
  broadcast(`t_${tid}`, 'board_result.confirmed', { boardResultId: `br_${brid}` });
  broadcast(`t_${tid}`, 'standings.updated', { roundNumber: row.round_number, isProvisional: false });
  const roundTransition = autoAdvanceRound(db, tid, row.round_number);

  const saved = db.prepare('SELECT status, calculated_raw_score FROM board_results WHERE id = ?').get(brid);
  return res.sendData({ boardResultId: `br_${brid}`, status: saved.status, tableNumber: newTable, calculatedRawScore: saved.calculated_raw_score, roundTransition });
});

// POST /tournaments/:tournamentId/director/entries/:entryId/move
router.post('/:tournamentId/director/entries/:entryId/move', requireDirector, function moveEntry(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));
  const { roundNumber, tableNumber, seat, reason } = req.body;

  if (!roundNumber || !tableNumber || !seat) {
    return res.sendError('validation_error', 'roundNumber, tableNumber, and seat are required.');
  }

  const assignment = db.prepare(`
    SELECT ta.id FROM table_assignments ta
    JOIN rounds r ON r.id = ta.round_id
    WHERE ta.tournament_id = ? AND r.round_number = ? AND ta.table_number = ?
    LIMIT 1
  `).get(tid, roundNumber, tableNumber);

  if (!assignment) return res.sendError('not_found', 'Table assignment not found.', undefined, 404);

  // Get player for this entry
  const member = db.prepare('SELECT player_id FROM entry_members WHERE entry_id = ? AND member_order = 1').get(eid);

  // Update or insert the seat
  const existingSeat = db.prepare(
    'SELECT id FROM table_seats WHERE table_assignment_id = ? AND seat = ?'
  ).get(assignment.id, seat);

  if (existingSeat) {
    db.prepare('UPDATE table_seats SET player_id = ?, entry_id = ? WHERE id = ?')
      .run(member ? member.player_id : null, eid, existingSeat.id);
  } else {
    db.prepare('INSERT INTO table_seats (table_assignment_id, seat, player_id, entry_id) VALUES (?, ?, ?, ?)')
      .run(assignment.id, seat, member ? member.player_id : null, eid);
  }

  if (reason) {
    db.prepare('INSERT INTO audit_log (tournament_id, action, entity_type, entity_id, data) VALUES (?, ?, ?, ?, ?)')
      .run(tid, 'entry_moved', 'entry', eid, JSON.stringify({ roundNumber, tableNumber, seat, reason }));
  }

  broadcast(`t_${tid}`, 'movement.published', { roundNumber, tableNumber, seat, entryId: `e_${eid}` });
  return res.sendData({ entryId: `e_${eid}`, roundNumber, tableNumber, seat });
});

// POST /tournaments/:tournamentId/director/messages
router.post('/:tournamentId/director/messages', requireDirector, function sendMessage(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { targetType, targetTableNumber, targetEntryId, messageText } = req.body;

  if (!targetType) return res.sendError('validation_error', 'targetType is required.');
  if (!messageText) return res.sendError('validation_error', 'messageText is required.');

  const eid = targetEntryId ? parseInt(targetEntryId.replace('e_', '')) : null;

  const result = db.prepare(`
    INSERT INTO director_messages (tournament_id, target_type, target_table_number, target_entry_id, message_text)
    VALUES (?, ?, ?, ?, ?)
  `).run(tid, targetType, targetTableNumber || null, eid, messageText);

  broadcast(`t_${tid}`, 'director.message', {
    messageId: result.lastInsertRowid,
    targetType,
    targetTableNumber: targetTableNumber || null,
    targetEntryId: eid ? `e_${eid}` : null,
    messageText
  });

  return res.sendData({ messageId: result.lastInsertRowid }, 201);
});

// GET /tournaments/:tournamentId/director/messages
router.get('/:tournamentId/director/messages', requireDirector, function listMessages(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rows = db.prepare(
    'SELECT * FROM director_messages WHERE tournament_id = ? ORDER BY created_at DESC'
  ).all(tid);
  return res.sendData(rows.map(r => ({
    messageId: r.id,
    targetType: r.target_type,
    targetTableNumber: r.target_table_number,
    messageText: r.message_text,
    createdAt: r.created_at
  })));
});

// GET /tournaments/:tournamentId/director/audit-log
router.get('/:tournamentId/director/audit-log', requireDirector, function getAuditLog(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rows = db.prepare(
    'SELECT * FROM audit_log WHERE tournament_id = ? ORDER BY created_at DESC LIMIT 500'
  ).all(tid);
  return res.sendData(rows.map(r => ({
    logId: r.id,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    data: r.data ? JSON.parse(r.data) : null,
    createdAt: r.created_at
  })));
});

module.exports = router;
