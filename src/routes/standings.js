// src/routes/standings.js
// Live and final standings, personal standing, and history endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requirePlayer } = require('../middleware/auth');
const { recalculateStandings } = require('../services/standingsCalculator');

const router = express.Router();

// GET /tournaments/:tournamentId/standings
router.get('/:tournamentId/standings', function getStandings(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  if (!tournament.live_standings_visible && !req.isDirector) {
    return res.sendData({
      basis: { tournamentType: tournament.tournament_type, rankingUnit: 'entry' },
      rows: [],
      visible: false
    });
  }

  const rows = recalculateStandings(tid);
  return res.sendData({
    basis: { tournamentType: tournament.tournament_type, rankingUnit: 'entry' },
    rows
  });
});

// GET /tournaments/:tournamentId/my-standing
router.get('/:tournamentId/my-standing', requirePlayer, function myStanding(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const entry = db.prepare(`
    SELECT e.id FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE em.player_id = ? AND e.tournament_id = ? AND e.deleted_at IS NULL
    LIMIT 1
  `).get(req.playerId, tid);

  if (!entry) return res.sendError('not_found', 'No entry found for this player.', undefined, 404);

  const allRows = recalculateStandings(tid);
  const myIndex = allRows.findIndex(r => r.entryId === `e_${entry.id}`);
  if (myIndex === -1) return res.sendError('not_found', 'Standing not found.', undefined, 404);

  const self = allRows[myIndex];
  const neighbors = [];
  if (myIndex > 0) neighbors.push(allRows[myIndex - 1]);
  if (myIndex < allRows.length - 1) neighbors.push(allRows[myIndex + 1]);

  return res.sendData({ self, neighbors });
});

// GET /tournaments/:tournamentId/standings/history
router.get('/:tournamentId/standings/history', function standingsHistory(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT id FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const rounds = db.prepare(
    "SELECT round_number FROM rounds WHERE tournament_id = ? AND status IN ('open','closed') ORDER BY round_number"
  ).all(tid);

  const current = recalculateStandings(tid);
  const currentPositions = Object.fromEntries(current.map(row => [row.entryId, row.rank]));
  const snapshots = rounds.map(round => ({
    roundNumber: round.round_number,
    rows: recalculateStandings(tid, round.round_number).map(row => ({
      ...row,
      currentPosition: currentPositions[row.entryId] || null
    }))
  }));

  return res.sendData({
    snapshots,
    current
  });
});

// GET /tournaments/:tournamentId/my-history
router.get('/:tournamentId/my-history', requirePlayer, function myHistory(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));

  const entry = db.prepare(`
    SELECT e.id, e.entry_type FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE em.player_id = ? AND e.tournament_id = ? AND e.deleted_at IS NULL
    LIMIT 1
  `).get(req.playerId, tid);

  if (!entry) return res.sendData([]);

  // Get all rounds this player was seated
  const seatHistory = db.prepare(`
    SELECT r.round_number, ta.table_number, ta.board_start, ta.board_end,
           ts.seat, ts.entry_id
    FROM table_seats ts
    JOIN table_assignments ta ON ta.id = ts.table_assignment_id
    JOIN rounds r ON r.id = ta.round_id
    WHERE ts.player_id = ? AND ta.tournament_id = ?
    ORDER BY r.round_number
  `).all(req.playerId, tid);

  const history = seatHistory.map(sh => {
    // Get other players at same table/round
    const tablemates = db.prepare(`
      SELECT ts2.seat, ts2.player_id, ts2.entry_id, p.full_name
      FROM table_seats ts2
      JOIN table_assignments ta2 ON ta2.id = ts2.table_assignment_id
      JOIN rounds r2 ON r2.id = ta2.round_id
      LEFT JOIN players p ON p.id = ts2.player_id
      WHERE ta2.tournament_id = ? AND r2.round_number = ? AND ta2.table_number = ? AND ts2.player_id != ?
    `).all(tid, sh.round_number, sh.table_number, req.playerId);

    const myCompass = (sh.seat === 'N' || sh.seat === 'S') ? 'NS' : 'EW';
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
