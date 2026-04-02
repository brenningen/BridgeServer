// src/routes/director.js
// Director-only endpoints: dashboard, missing scores, disputes, score overrides, entry moves, messages.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { recalculateStandings } = require('../services/standingsCalculator');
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

  return res.sendData({ boardResultId: `br_${brid}`, status: newStatus });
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
