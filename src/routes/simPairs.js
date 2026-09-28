// src/routes/simPairs.js
// Simultaneous Pairs reference database — import, query, and delete endpoints.

const express = require('express');
const multer  = require('multer');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');
const { importFromUrls, importFromBuffers, backfillHandsFromCommentary, attachCommentaryFromUrl } = require('../services/simPairsImporter');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB per file
});

// GET /api/v1/sim-pairs
// List all imported sim tournaments.
router.get('/', function listSimTournaments(req, res) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM sim_tournaments ORDER BY imported_at DESC').all();
  return res.sendData(rows.map(formatTournament));
});

// GET /api/v1/sim-pairs/:id
// Get one sim tournament with a per-board summary.
router.get('/:id', function getSimTournament(req, res) {
  const db = getDb();
  const id = parseId(req.params.id);
  const t  = db.prepare('SELECT * FROM sim_tournaments WHERE id = ?').get(id);
  if (!t) return res.sendError('not_found', 'Sim tournament not found.', undefined, 404);

  const boards  = db.prepare('SELECT * FROM sim_boards WHERE sim_tournament_id = ? ORDER BY board_number').all(id);
  const summary = db.prepare(`
    SELECT board_number, COUNT(*) as score_count, SUM(frequency) as total_plays
    FROM sim_frequencies WHERE sim_tournament_id = ? GROUP BY board_number
  `).all(id);
  const summaryMap = Object.fromEntries(summary.map(s => [s.board_number, s]));

  return res.sendData({
    ...formatTournament(t),
    boards: boards.map(b => ({
      boardNumber:  b.board_number,
      dealer:       b.dealer,
      vulnerability: b.vulnerability,
      hcp:          { N: b.hcp_north, S: b.hcp_south, E: b.hcp_east, W: b.hcp_west },
      scoreCount:   summaryMap[b.board_number]?.score_count  || 0,
      totalPlays:   summaryMap[b.board_number]?.total_plays  || 0,
    })),
  });
});

// GET /api/v1/sim-pairs/:id/boards/:boardNum
// Get full data for one board: deal, HCP, all frequency rows, commentary.
router.get('/:id/boards/:boardNum', function getSimBoard(req, res) {
  const db       = getDb();
  const id       = parseId(req.params.id);
  const boardNum = parseInt(req.params.boardNum);

  const board       = db.prepare('SELECT * FROM sim_boards WHERE sim_tournament_id = ? AND board_number = ?').get(id, boardNum);
  const frequencies = db.prepare('SELECT * FROM sim_frequencies WHERE sim_tournament_id = ? AND board_number = ? ORDER BY score DESC').all(id, boardNum);
  const commentary  = db.prepare('SELECT commentary_text FROM sim_board_commentary WHERE sim_tournament_id = ? AND board_number = ?').get(id, boardNum);

  if (!board && frequencies.length === 0) {
    return res.sendError('not_found', 'Board not found.', undefined, 404);
  }

  return res.sendData({
    boardNumber:    boardNum,
    dealer:         board?.dealer        || null,
    vulnerability:  board?.vulnerability || null,
    dealString:     board?.deal_string   || null,
    hcp:               board ? { N: board.hcp_north, S: board.hcp_south, E: board.hcp_east, W: board.hcp_west } : null,
    makeableContracts: board?.makeable_contracts ? JSON.parse(board.makeable_contracts) : null,
    commentary:        commentary?.commentary_text || null,
    frequencies:    frequencies.map(f => ({
      score:          f.score,
      frequency:      f.frequency,
      facFreq:        f.fac_freq,
      nsMatchpoints:  f.ns_matchpoints,
      ewMatchpoints:  f.ew_matchpoints,
    })),
  });
});

// POST /api/v1/sim-pairs/import
// Import from URLs. name is optional — derived from page title or tournament ID if omitted.
// Body: { name?, pageUrl } or { name?, csvUrl, pbnUrl?, commentaryUrl?, sessionId?, date?, siteName?, externalTournamentId? }
router.post('/import', requireDirector, async function importFromUrl(req, res) {
  const { name, sessionId, date, pageUrl, csvUrl, pbnUrl, commentaryUrl, siteName, externalTournamentId } = req.body;
  if (!pageUrl && !csvUrl && !pbnUrl) {
    return res.sendError('validation_error', 'Provide pageUrl, or at least one of csvUrl / pbnUrl.');
  }
  try {
    const result = await importFromUrls({ name, sessionId, date, pageUrl, csvUrl, pbnUrl, commentaryUrl, siteName, externalTournamentId });
    return res.sendData(result, 201);
  } catch (err) {
    return res.sendError('import_error', err.message);
  }
});

// POST /api/v1/sim-pairs/import/file
// Import from uploaded files. name is optional for file imports (falls back to externalTournamentId or generic label).
// Form fields: name?, sessionId?, date?, siteName?, externalTournamentId?
// Files: csvFile, pbnFile, commentaryFile
router.post('/import/file', requireDirector, upload.fields([
  { name: 'csvFile',         maxCount: 1 },
  { name: 'pbnFile',         maxCount: 1 },
  { name: 'commentaryFile',  maxCount: 1 },
]), async function importFromFile(req, res) {
  const { name, sessionId, date, siteName, externalTournamentId } = req.body || {};

  const csvBuffer        = req.files?.csvFile?.[0]?.buffer        || null;
  const pbnBuffer        = req.files?.pbnFile?.[0]?.buffer        || null;
  const commentaryBuffer = req.files?.commentaryFile?.[0]?.buffer || null;

  if (!csvBuffer && !pbnBuffer) {
    return res.sendError('validation_error', 'Provide at least csvFile or pbnFile.');
  }

  try {
    const result = await importFromBuffers({ name, sessionId, date, siteName, externalTournamentId, csvBuffer, pbnBuffer, commentaryBuffer });
    return res.sendData(result, 201);
  } catch (err) {
    return res.sendError('import_error', err.message);
  }
});

// POST /api/v1/sim-pairs/:id/hands-from-commentary
// Read hands from the stored commentary for boards that have no deal (e.g. no PBN was imported).
router.post('/:id/hands-from-commentary', requireDirector, function handsFromCommentary(req, res) {
  const db = getDb();
  const id = parseId(req.params.id);
  if (!db.prepare('SELECT id FROM sim_tournaments WHERE id = ?').get(id)) {
    return res.sendError('not_found', 'Sim tournament not found.', undefined, 404);
  }
  return res.sendData(backfillHandsFromCommentary(id));
});

// POST /api/v1/sim-pairs/:id/commentary  { commentaryUrl }
// Attach a commentary PDF to an existing import (and read hands from it for boards without a deal).
router.post('/:id/commentary', requireDirector, async function attachCommentary(req, res) {
  const db = getDb();
  const id = parseId(req.params.id);
  if (!db.prepare('SELECT id FROM sim_tournaments WHERE id = ?').get(id)) {
    return res.sendError('not_found', 'Sim tournament not found.', undefined, 404);
  }
  if (!req.body?.commentaryUrl) return res.sendError('validation_error', 'commentaryUrl is required.');
  try {
    return res.sendData(await attachCommentaryFromUrl(id, req.body.commentaryUrl));
  } catch (err) {
    return res.sendError('import_error', err.message);
  }
});

// DELETE /api/v1/sim-pairs/:id
router.delete('/:id', requireDirector, function deleteSimTournament(req, res) {
  const db = getDb();
  const id = parseId(req.params.id);
  if (!db.prepare('SELECT id FROM sim_tournaments WHERE id = ?').get(id)) {
    return res.sendError('not_found', 'Sim tournament not found.', undefined, 404);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM sim_board_commentary WHERE sim_tournament_id = ?').run(id);
    db.prepare('DELETE FROM sim_frequencies WHERE sim_tournament_id = ?').run(id);
    db.prepare('DELETE FROM sim_boards WHERE sim_tournament_id = ?').run(id);
    db.prepare('DELETE FROM sim_tournaments WHERE id = ?').run(id);
  })();
  return res.sendData({ deleted: true, id: `sp_${id}` });
});

// ─── helpers ──────────────────────────────────────────────────────────────────

function parseId(raw) { return parseInt(String(raw).replace('sp_', '')); }

function formatTournament(t) {
  return {
    id:                   `sp_${t.id}`,
    sessionId:            t.session_id,
    name:                 t.name,
    date:                 t.date,
    sourceUrl:            t.source_url,
    siteName:             t.site_name,
    externalTournamentId: t.external_tournament_id,
    totalBoards:          t.total_boards,
    importedAt:           t.imported_at,
  };
}

module.exports = router;
