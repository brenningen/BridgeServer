// src/routes/access.js
// Access tokens, player join, and check-in endpoints.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector, requirePlayer, generateSessionToken } = require('../middleware/auth');
const { broadcast } = require('../realtime/events');

const router = express.Router();

function generateToken() {
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// POST /tournaments/:tournamentId/access-tokens
router.post('/:tournamentId/access-tokens', requireDirector, function createAccessToken(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { playerId } = req.body;
  if (!playerId) return res.sendError('validation_error', 'playerId is required.');

  const pid = parseInt(playerId.replace('pl_', ''));
  const player = db.prepare('SELECT * FROM players WHERE id = ?').get(pid);
  if (!player) return res.sendError('not_found', 'Player not found.', undefined, 404);

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(); // 2 hours

  const result = db.prepare(
    'INSERT INTO access_tokens (tournament_id, player_id, token, expires_at) VALUES (?, ?, ?, ?)'
  ).run(tid, pid, token, expiresAt);

  return res.sendData({ tokenId: `tok_${result.lastInsertRowid}`, token, expiresAt }, 201);
});

// POST /tournaments/:tournamentId/join
router.post('/:tournamentId/join', function joinTournament(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { token } = req.body;
  if (!token) return res.sendError('validation_error', 'token is required.');

  const accessToken = db.prepare(
    "SELECT * FROM access_tokens WHERE token = ? AND tournament_id = ? AND used_at IS NULL AND expires_at > datetime('now')"
  ).get(token, tid);
  if (!accessToken) return res.sendError('auth_invalid', 'Token is invalid or expired.', undefined, 401);

  const player = db.prepare('SELECT * FROM players WHERE id = ?').get(accessToken.player_id);
  const entry = db.prepare(`
    SELECT e.* FROM entries e
    JOIN entry_members em ON em.entry_id = e.id
    WHERE em.player_id = ? AND e.tournament_id = ? AND e.deleted_at IS NULL
    LIMIT 1
  `).get(accessToken.player_id, tid);
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);

  // Create session token
  const sessionToken = generateSessionToken({ playerId: accessToken.player_id, tournamentId: tid });
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

  db.prepare(
    'INSERT INTO player_sessions (tournament_id, player_id, session_token, expires_at) VALUES (?, ?, ?, ?)'
  ).run(tid, accessToken.player_id, sessionToken, expiresAt);

  // Mark token as used
  db.prepare("UPDATE access_tokens SET used_at = datetime('now') WHERE id = ?").run(accessToken.id);

  return res.sendData({
    sessionToken,
    player: { playerId: `pl_${player.id}`, fullName: player.full_name },
    entry: entry ? {
      entryId: `e_${entry.id}`,
      entryType: entry.entry_type,
      entryNumber: entry.entry_number
    } : null,
    tournament: {
      tournamentId: `t_${tournament.id}`,
      name: tournament.name,
      status: tournament.status
    }
  });
});

// POST /tournaments/:tournamentId/check-in
router.post('/:tournamentId/check-in', requirePlayer, function checkIn(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { entryId } = req.body;
  if (!entryId) return res.sendError('validation_error', 'entryId is required.');

  const eid = parseInt(entryId.replace('e_', ''));
  const entry = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!entry) return res.sendError('not_found', 'Entry not found.', undefined, 404);

  // Verify this player is a member of this entry
  const membership = db.prepare(
    'SELECT * FROM entry_members WHERE entry_id = ? AND player_id = ?'
  ).get(eid, req.playerId);
  if (!membership) return res.sendError('forbidden', 'You are not a member of this entry.', undefined, 403);

  db.prepare("UPDATE entries SET check_in_status = 'checked_in' WHERE id = ?").run(eid);
  broadcast(`t_${tid}`, 'checkin.updated', { entryId: `e_${eid}`, checkInStatus: 'checked_in' });

  return res.sendData({ entryId: `e_${eid}`, checkInStatus: 'checked_in' });
});

// POST /tournaments/:tournamentId/director/check-in  (director override)
router.post('/:tournamentId/director/check-in', requireDirector, function directorCheckIn(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { entryId, checkInStatus } = req.body;
  if (!entryId) return res.sendError('validation_error', 'entryId is required.');

  const eid = parseInt(entryId.replace('e_', ''));
  const entry = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!entry) return res.sendError('not_found', 'Entry not found.', undefined, 404);

  const status = checkInStatus || 'checked_in';
  db.prepare('UPDATE entries SET check_in_status = ? WHERE id = ?').run(status, eid);
  broadcast(`t_${tid}`, 'checkin.updated', { entryId: `e_${eid}`, checkInStatus: status });

  return res.sendData({ entryId: `e_${eid}`, checkInStatus: status });
});

module.exports = router;
