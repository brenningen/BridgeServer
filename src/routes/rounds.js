// src/routes/rounds.js
// Round lifecycle: list, get, open, close, pause, resume.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { broadcast } = require('../realtime/events');

const router = express.Router();

function formatRound(row) {
  return {
    roundNumber: row.round_number,
    status: row.status,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    timerStartedAt: row.timer_started_at,
    timerDurationSeconds: row.timer_duration_seconds
  };
}

// GET /tournaments/:tournamentId/rounds
router.get('/:tournamentId/rounds', function listRounds(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rows = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? ORDER BY round_number').all(tid);
  return res.sendData(rows.map(formatRound));
});

// GET /tournaments/:tournamentId/rounds/:roundNumber
router.get('/:tournamentId/rounds/:roundNumber', function getRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rn = parseInt(req.params.roundNumber);
  const row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
  if (!row) return res.sendError('not_found', 'Round not found.', undefined, 404);
  return res.sendData(formatRound(row));
});

// POST /tournaments/:tournamentId/rounds/:roundNumber/open
router.post('/:tournamentId/rounds/:roundNumber/open', requireDirector, function openRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rn = parseInt(req.params.roundNumber);
  const { timerDurationSeconds } = req.body;

  let row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
  
  // If no round exists, movement must be generated or published by players first.
  if (!row) {
    const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
    if (!tournament) {
      return res.sendError('not_found', 'Tournament not found.', undefined, 404);
    }

    if (tournament.tournament_type === 'simple' && rn >= 1 && rn <= (tournament.number_of_rounds || 1)) {
      const created = db.prepare(
        "INSERT INTO rounds (tournament_id, round_number, status) VALUES (?, ?, 'scheduled')"
      ).run(tid, rn);
      row = db.prepare('SELECT * FROM rounds WHERE id = ?').get(created.lastInsertRowid);
    }

    if (!row) {
      const anyRound = db.prepare('SELECT id FROM rounds WHERE tournament_id = ? LIMIT 1').get(tid);
      const msg = anyRound
        ? `Round ${rn} not found.`
        : tournament.tournament_type === 'running-dummy'
          ? 'No hand assignment exists yet. Players must publish the hand assignment before opening it.'
          : 'No seating exists yet. Players must publish the hand seating, or the director may generate movement.';
      return res.sendError('not_found', msg, undefined, 404);
    }
  }

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE rounds SET status = 'open', opened_at = ?, timer_started_at = ?, timer_duration_seconds = ?
    WHERE id = ?
  `).run(now, now, timerDurationSeconds || null, row.id);

  // Set tournament to in_progress if not already
  db.prepare("UPDATE tournaments SET status = 'in_progress' WHERE id = ? AND status IN ('ready','paused')").run(tid);

  broadcast(`t_${tid}`, 'round.opened', { roundNumber: rn });
  return res.sendData({ roundNumber: rn, status: 'open', openedAt: now });
});

// POST /tournaments/:tournamentId/rounds/:roundNumber/close
router.post('/:tournamentId/rounds/:roundNumber/close', requireDirector, function closeRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rn = parseInt(req.params.roundNumber);
  const row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
  if (!row) return res.sendError('not_found', 'Round not found.', undefined, 404);

  const now = new Date().toISOString();
  db.prepare("UPDATE rounds SET status = 'closed', closed_at = ? WHERE id = ?").run(now, row.id);

  broadcast(`t_${tid}`, 'round.closed', { roundNumber: rn });
  return res.sendData({ roundNumber: rn, status: 'closed', closedAt: now });
});

// POST /tournaments/:tournamentId/rounds/:roundNumber/pause
router.post('/:tournamentId/rounds/:roundNumber/pause', requireDirector, function pauseRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rn = parseInt(req.params.roundNumber);
  const row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
  if (!row) return res.sendError('not_found', 'Round not found.', undefined, 404);

  db.prepare("UPDATE rounds SET timer_started_at = NULL WHERE id = ?").run(row.id);
  db.prepare("UPDATE tournaments SET status = 'paused' WHERE id = ?").run(tid);

  broadcast(`t_${tid}`, 'round.paused', { roundNumber: rn });
  return res.sendData({ roundNumber: rn, status: 'paused' });
});

// POST /tournaments/:tournamentId/rounds/:roundNumber/resume
router.post('/:tournamentId/rounds/:roundNumber/resume', requireDirector, function resumeRound(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const rn = parseInt(req.params.roundNumber);
  const row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
  if (!row) return res.sendError('not_found', 'Round not found.', undefined, 404);

  const now = new Date().toISOString();
  db.prepare("UPDATE rounds SET timer_started_at = ? WHERE id = ?").run(now, row.id);
  db.prepare("UPDATE tournaments SET status = 'in_progress' WHERE id = ?").run(tid);

  broadcast(`t_${tid}`, 'round.opened', { roundNumber: rn, resumed: true });
  return res.sendData({ roundNumber: rn, status: 'open', timerStartedAt: now });
});

module.exports = router;
