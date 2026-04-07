// src/routes/rounds.js
// Round lifecycle: list, get, open, close, pause, resume.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { broadcast } = require('../realtime/events');
const { generateRunningDummyMovement, saveMovement } = require('../services/movementGenerator');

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
  
  // If no round found, check if we should auto-generate for RunningDummy
  if (!row) {
    const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
    if (!tournament) {
      return res.sendError('not_found', 'Tournament not found.', undefined, 404);
    }

    // For RunningDummy, auto-generate all 7 rounds if trying to open round 1 and no rounds exist
    if (tournament.tournament_type === 'running-dummy' && rn === 1) {
      const anyRound = db.prepare('SELECT id FROM rounds WHERE tournament_id = ? LIMIT 1').get(tid);
      if (!anyRound) {
        // Auto-generate all 7 rounds
        try {
          const entries = db.prepare('SELECT id FROM entries WHERE tournament_id = ? AND check_in_status = ?').all(tid, 'checked_in');
          if (entries.length !== 7) {
            return res.sendError('validation_error', `RunningDummy requires exactly 7 checked-in entries. Found ${entries.length}.`, undefined, 400);
          }
          const entryIds = entries.map(e => e.id);
          const bpr = tournament.boards_per_round || 3;
          const rounds = generateRunningDummyMovement(tid, null, entryIds, bpr, 7);
          saveMovement(tid, null, rounds);
          // Now fetch the round again
          row = db.prepare('SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ?').get(tid, rn);
        } catch (err) {
          return res.sendError('validation_error', `Failed to auto-generate movement: ${err.message}`, undefined, 400);
        }
      } else {
        // Rounds exist but the specific round wasn't found
        return res.sendError('not_found', `Round ${rn} not found.`, undefined, 404);
      }
    } else {
      // Not RunningDummy or not round 1
      const anyRound = db.prepare('SELECT id FROM rounds WHERE tournament_id = ? LIMIT 1').get(tid);
      const msg = anyRound
        ? `Round ${rn} not found.`
        : 'No rounds exist yet. Please click "Generate Movement" before opening a round.';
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
