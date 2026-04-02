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

  // Find current open round, or next scheduled round if none is open
  const currentRound = db.prepare(`
    SELECT * FROM rounds
    WHERE tournament_id = ? AND status IN ('open','scheduled')
    ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, round_number ASC
    LIMIT 1
  `).get(tid);

  let currentAssignment = null;
  if (currentRound) {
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
        WHERE ts2.table_assignment_id = ? AND ts2.player_id != ?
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
      tournamentType: tournament.tournament_type
    },
    currentAssignment
  });
});

// GET /tournaments/:tournamentId/my-rounds/current
router.get('/:tournamentId/my-rounds/current', requirePlayer, function myCurrentRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const currentRound = db.prepare(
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

module.exports = router;
