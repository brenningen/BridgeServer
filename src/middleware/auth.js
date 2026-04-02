// src/middleware/auth.js
// Authentication middleware for director and player routes.

const jwt = require('jsonwebtoken');
const { getDb } = require('../db/database');

const JWT_SECRET = process.env.JWT_SECRET || 'bridge-server-dev-secret-change-in-production';

function generateSessionToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '12h' });
}

function verifySessionToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

// Middleware: require a valid director token (from Authorization header or X-Director-Token header)
function requireDirector(req, res, next) {
  const header = req.headers['authorization'] || req.headers['x-director-token'];
  if (!header) return res.sendError('auth_required', 'Director authentication required.', undefined, 401);

  const token = header.replace(/^Bearer\s+/i, '').trim();
  const db = getDb();
  const row = db.prepare('SELECT id FROM director_tokens WHERE token = ?').get(token);
  if (!row) return res.sendError('auth_invalid', 'Invalid director token.', undefined, 401);

  req.isDirector = true;
  next();
}

// Middleware: require a valid player session token
function requirePlayer(req, res, next) {
  const header = req.headers['authorization'];
  if (!header) return res.sendError('auth_required', 'Player session token required.', undefined, 401);

  const token = header.replace(/^Bearer\s+/i, '').trim();
  try {
    const payload = verifySessionToken(token);
    const db = getDb();
    const session = db.prepare(
      "SELECT * FROM player_sessions WHERE session_token = ? AND expires_at > datetime('now')"
    ).get(token);
    if (!session) return res.sendError('auth_invalid', 'Session expired or invalid.', undefined, 401);

    req.playerId = session.player_id;
    req.tournamentId = session.tournament_id;
    req.sessionToken = token;
    next();
  } catch (err) {
    return res.sendError('auth_invalid', 'Invalid session token.', undefined, 401);
  }
}

// Middleware: allow either director or player (attaches what we found)
function requireAuth(req, res, next) {
  const header = req.headers['authorization'] || req.headers['x-director-token'];
  if (!header) return res.sendError('auth_required', 'Authentication required.', undefined, 401);

  const token = header.replace(/^Bearer\s+/i, '').trim();
  const db = getDb();

  // Try director token first
  const dirRow = db.prepare('SELECT id FROM director_tokens WHERE token = ?').get(token);
  if (dirRow) {
    req.isDirector = true;
    return next();
  }

  // Try player session
  const session = db.prepare(
    "SELECT * FROM player_sessions WHERE session_token = ? AND expires_at > datetime('now')"
  ).get(token);
  if (session) {
    req.playerId = session.player_id;
    req.tournamentId = session.tournament_id;
    req.sessionToken = token;
    return next();
  }

  return res.sendError('auth_invalid', 'Invalid or expired token.', undefined, 401);
}

module.exports = { requireDirector, requirePlayer, requireAuth, generateSessionToken, verifySessionToken };
