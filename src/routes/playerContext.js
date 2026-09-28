// src/routes/playerContext.js
// Player-facing context endpoints: /me, /my-rounds/current, /players/:id/seat-history

const express = require('express');
const { getDb } = require('../db/database');
const { requirePlayer, requireAuth } = require('../middleware/auth');

const router = express.Router();

// GET /tournaments/:tournamentId/me
router.get('/:tournamentId/me', requirePlayer, function getMe(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const player = db.prepare('SELECT * FROM players WHERE id = ?').get(req.playerId);
  if (!player) return res.sendError('not_found', 'Player not found.', undefined, 404);

  const entry = db.prepare(`
    SELECT e.* FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE em.player_id = ? AND e.tournament_id = ? AND e.deleted_at IS NULL
    LIMIT 1
  `).get(req.playerId, tid);

  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  const simTotalBoards = tournament?.sim_pairs_tournament_id
    ? db.prepare('SELECT total_boards FROM sim_tournaments WHERE id = ?').get(tournament.sim_pairs_tournament_id)?.total_boards
    : null;

  const availablePlayers = tournament
    ? db.prepare(`
        SELECT e.id as entry_id, e.display_name, p.full_name
        FROM entries e
        JOIN entry_members em ON em.entry_id = e.id AND em.member_order = 1
        JOIN players p ON p.id = em.player_id
        WHERE e.tournament_id = ? AND e.check_in_status = 'checked_in' AND e.deleted_at IS NULL
        ORDER BY e.entry_number
      `).all(tid).map(row => ({
        entryId: `e_${row.entry_id}`,
        displayName: row.display_name || row.full_name,
        fullName: row.full_name
      }))
    : [];
  const nextRoundNumber = tournament
    ? db.prepare('SELECT COALESCE(MAX(round_number), 0) + 1 AS next_round FROM rounds WHERE tournament_id = ?').get(tid).next_round
    : null;

  // RunningDummy uses one hand per round. Keep the latest hand visible after it
  // closes so players retain their seat assignment until the next hand exists.
  const currentRound = ['running-dummy', 'simple'].includes(tournament?.tournament_type)
    ? db.prepare(`
        SELECT * FROM rounds
        WHERE tournament_id = ?
        ORDER BY round_number DESC
        LIMIT 1
      `).get(tid)
    : db.prepare(`
        SELECT * FROM rounds
        WHERE tournament_id = ? AND status IN ('open','scheduled')
        ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, round_number ASC
        LIMIT 1
      `).get(tid);

  // Simple tournaments: the most recently saved seating for each table, e.g. { 1: { N: 'e_82', ... } }
  const lastSeatingByTable = {};
  if (tournament?.tournament_type === 'simple') {
    const rows = db.prepare(`
      SELECT ta.table_number, ts.seat, ts.entry_id
      FROM table_assignments ta
      JOIN table_seats ts ON ts.table_assignment_id = ta.id
      WHERE ta.id IN (
        SELECT (SELECT ta2.id FROM table_assignments ta2
                WHERE ta2.tournament_id = ta1.tournament_id AND ta2.table_number = ta1.table_number
                ORDER BY ta2.round_number DESC, ta2.id DESC LIMIT 1)
        FROM table_assignments ta1 WHERE ta1.tournament_id = ?
        GROUP BY ta1.table_number
      )
    `).all(tid);
    for (const row of rows) {
      if (!lastSeatingByTable[row.table_number]) lastSeatingByTable[row.table_number] = {};
      if (row.entry_id) lastSeatingByTable[row.table_number][row.seat] = `e_${row.entry_id}`;
    }
  }

  let currentAssignment = null;
  let currentTables = [];
  if (currentRound) {
    if (tournament?.tournament_type === 'simple') {
      const assignments = db.prepare(
        'SELECT id, table_number, board_start, board_end FROM table_assignments WHERE tournament_id = ? AND round_id = ? ORDER BY table_number'
      ).all(tid, currentRound.id);
      const seats = db.prepare(`
        SELECT ts.table_assignment_id, ts.seat, ts.entry_id, e.display_name, p.full_name
        FROM table_seats ts
        LEFT JOIN entries e ON e.id = ts.entry_id
        LEFT JOIN players p ON p.id = ts.player_id
        WHERE ts.table_assignment_id IN (${assignments.map(() => '?').join(',') || 'NULL'})
        ORDER BY ts.table_assignment_id, ts.seat
      `).all(...assignments.map(assignment => assignment.id));
      currentTables = assignments.map(assignment => ({
        tableNumber: assignment.table_number,
        boardStart: assignment.board_start,
        boardEnd: assignment.board_end,
        seats: seats.filter(seat => seat.table_assignment_id === assignment.id).map(seat => ({
          seat: seat.seat,
          entryId: seat.entry_id ? `e_${seat.entry_id}` : null,
          displayName: seat.display_name || seat.full_name || null
        }))
      }));
    }
    const seat = db.prepare(`
      SELECT ts.seat, ta.table_number, ta.board_start, ta.board_end, ta.id as assignment_id
      FROM table_seats ts
      JOIN table_assignments ta ON ta.id = ts.table_assignment_id
      WHERE ts.player_id = ? AND ta.tournament_id = ?
        AND ta.round_id = ?
      LIMIT 1
    `).get(req.playerId, tid, currentRound.id);

    if (seat) {
      const myCompass = (seat.seat === 'N' || seat.seat === 'S') ? 'NS' : 'EW';

      const tablemates = db.prepare(`
        SELECT ts2.seat, ts2.player_id, ts2.entry_id, p.full_name
        FROM table_seats ts2
        LEFT JOIN players p ON p.id = ts2.player_id
        WHERE ts2.table_assignment_id = ? AND ts2.player_id IS NOT NULL AND ts2.player_id != ?
      `).all(seat.assignment_id, req.playerId);

      const partner = tablemates.find(t => {
        const tc = (t.seat === 'N' || t.seat === 'S') ? 'NS' : 'EW';
        return tc === myCompass;
      });
      const opponents = tablemates.filter(t => {
        const tc = (t.seat === 'N' || t.seat === 'S') ? 'NS' : 'EW';
        return tc !== myCompass;
      });

      const boards = [];
      for (let b = seat.board_start; b <= seat.board_end; b++) boards.push(b);

      currentAssignment = {
        roundNumber: currentRound.round_number,
        roundStatus: currentRound.status,
        tableNumber: seat.table_number,
        seat: seat.seat,
        compassGroup: myCompass,
        boards,
        partner: partner ? {
          playerId: `pl_${partner.player_id}`,
          fullName: partner.full_name,
          seat: partner.seat
        } : null,
        opponents: opponents.map(o => ({
          playerId: `pl_${o.player_id}`,
          fullName: o.full_name,
          seat: o.seat
        }))
      };
    }
  }

  return res.sendData({
    player: { playerId: `pl_${player.id}`, fullName: player.full_name },
    entry: entry ? {
      entryId: `e_${entry.id}`,
      entryType: entry.entry_type,
      entryNumber: entry.entry_number,
      displayName: entry.display_name
    } : null,
    tournament: {
      tournamentId: `t_${tournament.id}`,
      name: tournament.name,
      status: tournament.status,
      tournamentType: tournament.tournament_type,
      numberOfTables: tournament.number_of_tables || 1,
      totalBoards: tournament.total_boards || simTotalBoards || null,
      scoringFormat: tournament.scoring_format || 'duplicate',
      isSwiss: !!tournament.is_swiss
    },
    availablePlayers,
    currentTables,
    lastSeatingByTable,
    currentRoundNumber: currentRound ? currentRound.round_number : null,
    nextRoundNumber,
    currentAssignment
  });
});

// GET /tournaments/:tournamentId/my-rounds/current
router.get('/:tournamentId/my-rounds/current', requirePlayer, function myCurrentRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const tournament = db.prepare('SELECT tournament_type FROM tournaments WHERE id = ?').get(tid);
  const currentRound = tournament?.tournament_type === 'running-dummy'
    ? db.prepare(
        'SELECT * FROM rounds WHERE tournament_id = ? ORDER BY round_number DESC LIMIT 1'
      ).get(tid)
    : db.prepare(
        "SELECT * FROM rounds WHERE tournament_id = ? AND status = 'open' ORDER BY round_number DESC LIMIT 1"
      ).get(tid);

  if (!currentRound) return res.sendData({ currentRound: null });

  const seat = db.prepare(`
    SELECT ts.seat, ta.table_number, ta.board_start, ta.board_end, ta.id as assignment_id
    FROM table_seats ts
    JOIN table_assignments ta ON ta.id = ts.table_assignment_id
    WHERE ts.player_id = ? AND ta.tournament_id = ? AND ta.round_id = ?
    LIMIT 1
  `).get(req.playerId, tid, currentRound.id);

  // Board result status summary
  let boardSummary = [];
  if (seat) {
    for (let b = seat.board_start; b <= seat.board_end; b++) {
      const br = db.prepare(
        "SELECT status FROM board_results WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ? AND status != 'void' LIMIT 1"
      ).get(tid, currentRound.round_number, seat.table_number, b);
      boardSummary.push({ boardNumber: b, status: br ? br.status : 'not_entered' });
    }
  }

  return res.sendData({
    roundNumber: currentRound.round_number,
    roundStatus: currentRound.status,
    timerStartedAt: currentRound.timer_started_at,
    timerDurationSeconds: currentRound.timer_duration_seconds,
    assignment: seat ? {
      tableNumber: seat.table_number,
      seat: seat.seat,
      boardStart: seat.board_start,
      boardEnd: seat.board_end
    } : null,
    boardSummary
  });
});

// GET /tournaments/:tournamentId/seating-chart[?roundNumber=N]
router.get('/:tournamentId/seating-chart', requireAuth, function getSeatingChart(req, res) {
  const db  = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const requestedRound = req.query.roundNumber ? parseInt(req.query.roundNumber) : null;

  const currentRound = requestedRound
    ? db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, requestedRound)
    : db.prepare(`
        SELECT * FROM rounds
        WHERE tournament_id = ? AND status IN ('open','scheduled')
        ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, round_number ASC
        LIMIT 1
      `).get(tid);

  if (!currentRound) return res.sendData({ currentRound: null, tables: [] });

  const assignments = db.prepare(
    'SELECT table_number, board_start, board_end FROM table_assignments WHERE tournament_id = ? AND round_id = ? ORDER BY table_number'
  ).all(tid, currentRound.id);

  const seatQuery = db.prepare(`
    SELECT ts.seat, ts.player_id, p.full_name, ts.entry_id, e.display_name
    FROM table_seats ts
    JOIN table_assignments ta ON ta.id = ts.table_assignment_id
    LEFT JOIN players p ON p.id = ts.player_id
    LEFT JOIN entries e ON e.id = ts.entry_id
    WHERE ta.tournament_id = ? AND ta.round_id = ? AND ta.table_number = ?
    ORDER BY ts.seat
  `);

  const tables = assignments.map(row => {
    const seats = seatQuery.all(tid, currentRound.id, row.table_number);
    const boards = [];
    for (let b = row.board_start; b <= row.board_end; b++) boards.push(b);
    return {
      tableNumber: row.table_number,
      boards,
      seats: seats.map(s => ({
        seat: s.seat,
        playerId: `pl_${s.player_id}`,
        fullName: s.full_name,
        entryDisplayName: s.display_name || null
      }))
    };
  });

  return res.sendData({
    roundNumber: currentRound.round_number,
    roundStatus: currentRound.status,
    tables
  });
});

// GET /tournaments/:tournamentId/players/:playerId/seat-history
router.get('/:tournamentId/players/:playerId/seat-history', function getSeatHistory(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const pid = parseInt(req.params.playerId.replace('pl_', ''));

  const rows = db.prepare(`
    SELECT r.round_number, ta.table_number, ta.board_start, ta.board_end,
           ts.seat, ts.entry_id, ta.id as assignment_id
    FROM table_seats ts
    JOIN table_assignments ta ON ta.id = ts.table_assignment_id
    JOIN rounds r ON r.id = ta.round_id
    WHERE ts.player_id = ? AND ta.tournament_id = ?
    ORDER BY r.round_number
  `).all(pid, tid);

  const history = rows.map(sh => {
    const myCompass = (sh.seat === 'N' || sh.seat === 'S') ? 'NS' : 'EW';
    const tablemates = db.prepare(`
      SELECT ts2.seat, ts2.player_id, p.full_name
      FROM table_seats ts2
      LEFT JOIN players p ON p.id = ts2.player_id
      WHERE ts2.table_assignment_id = ? AND ts2.player_id != ?
    `).all(sh.assignment_id, pid);

    const partner = tablemates.find(t => {
      const tc = (t.seat === 'N' || t.seat === 'S') ? 'NS' : 'EW';
      return tc === myCompass;
    });
    const opponents = tablemates.filter(t => {
      const tc = (t.seat === 'N' || t.seat === 'S') ? 'NS' : 'EW';
      return tc !== myCompass;
    });

    const boards = [];
    for (let b = sh.board_start; b <= sh.board_end; b++) boards.push(b);

    return {
      roundNumber: sh.round_number,
      tableNumber: sh.table_number,
      seat: sh.seat,
      boards,
      partner: partner ? { playerId: `pl_${partner.player_id}`, fullName: partner.full_name, seat: partner.seat } : null,
      opponents: opponents.map(o => ({ playerId: `pl_${o.player_id}`, fullName: o.full_name, seat: o.seat }))
    };
  });

  return res.sendData(history);
});

// GET /tournaments/:tournamentId/unmatched-players
// Returns individual entries (awaiting partner) for a pairs tournament, visible to players.
router.get('/:tournamentId/unmatched-players', requirePlayer, function getUnmatchedPlayers(req, res) {
  const db  = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const entries = db.prepare(`
    SELECT e.id, e.display_name, em.player_id, p.full_name
    FROM entries e
    JOIN entry_members em ON em.entry_id = e.id AND em.member_order = 1
    JOIN players p ON p.id = em.player_id
    WHERE e.tournament_id = ? AND e.entry_type = 'individual' AND e.deleted_at IS NULL
    ORDER BY e.entry_number
  `).all(tid);

  return res.sendData(entries.map(e => ({
    entryId: `e_${e.id}`,
    playerId: `pl_${e.player_id}`,
    playerName: e.full_name
  })));
});

// POST /tournaments/:tournamentId/choose-partner
// Player selects another individual entry as their partner; merges both into a pair entry.
router.post('/:tournamentId/choose-partner', requirePlayer, function choosePartner(req, res) {
  const db  = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { partnerEntryId } = req.body;
  if (!partnerEntryId) return res.sendError('validation_error', 'partnerEntryId is required.');

  // Find the calling player's own individual entry
  const myEntry = db.prepare(`
    SELECT e.id FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE e.tournament_id = ? AND e.entry_type = 'individual' AND e.deleted_at IS NULL
      AND em.player_id = ?
    LIMIT 1
  `).get(tid, req.playerId);
  if (!myEntry) return res.sendError('not_found', 'You do not have an individual entry in this tournament.');

  const peid = parseInt(partnerEntryId.replace('e_', ''));
  if (peid === myEntry.id) return res.sendError('validation_error', 'Cannot pair with yourself.');

  const partnerEntry = db.prepare(
    "SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND entry_type = 'individual' AND deleted_at IS NULL"
  ).get(peid, tid);
  if (!partnerEntry) return res.sendError('not_found', 'Partner entry not found or already matched.');

  const pm = db.prepare('SELECT player_id FROM entry_members WHERE entry_id = ? AND member_order = 1').get(peid);
  const myName      = db.prepare('SELECT full_name FROM players WHERE id = ?').get(req.playerId);
  const partnerName = db.prepare('SELECT full_name FROM players WHERE id = ?').get(pm.player_id);
  const displayName = `${myName ? myName.full_name : req.playerId} / ${partnerName ? partnerName.full_name : pm.player_id}`;

  const count = db.prepare('SELECT COUNT(*) as c FROM entries WHERE tournament_id = ? AND deleted_at IS NULL').get(tid).c;

  const newId = db.transaction(() => {
    const ins = db.prepare(`
      INSERT INTO entries (tournament_id, section_id, entry_type, entry_number, display_name, registration_status, check_in_status)
      VALUES (?, ?, 'pair', ?, ?, 'registered', 'not_checked_in')
    `).run(tid, partnerEntry.section_id || null, count + 1, displayName);
    const newEntryId = ins.lastInsertRowid;
    db.prepare('INSERT INTO entry_members (entry_id, player_id, member_order, is_primary_contact) VALUES (?, ?, 1, 1)').run(newEntryId, req.playerId);
    db.prepare('INSERT INTO entry_members (entry_id, player_id, member_order, is_primary_contact) VALUES (?, ?, 2, 0)').run(newEntryId, pm.player_id);
    db.prepare("UPDATE entries SET deleted_at = datetime('now') WHERE id = ?").run(myEntry.id);
    db.prepare("UPDATE entries SET deleted_at = datetime('now') WHERE id = ?").run(peid);
    return newEntryId;
  })();

  return res.sendData({ entryId: `e_${newId}`, entryType: 'pair', displayName }, 201);
});

module.exports = router;
