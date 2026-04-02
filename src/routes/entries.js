// src/routes/entries.js
// Tournament entry management: create, list, get, update, delete.

const express = require('express');
const { getDb } = require('../db/database');
const { requireDirector } = require('../middleware/auth');

const router = express.Router();

function formatEntry(row, members) {
  return {
    entryId: `e_${row.id}`,
    entryType: row.entry_type,
    entryNumber: row.entry_number,
    displayName: row.display_name,
    registrationStatus: row.registration_status,
    checkInStatus: row.check_in_status,
    notes: row.notes,
    members: members || []
  };
}

function getEntryMembers(db, entryId) {
  return db.prepare(`
    SELECT em.member_order, em.is_primary_contact, p.id as player_id, p.full_name
    FROM entry_members em
    JOIN players p ON p.id = em.player_id
    WHERE em.entry_id = ?
    ORDER BY em.member_order
  `).all(entryId).map(r => ({
    playerId: `pl_${r.player_id}`,
    fullName: r.full_name,
    memberOrder: r.member_order,
    isPrimaryContact: !!r.is_primary_contact
  }));
}

// POST /tournaments/:tournamentId/entries
router.post('/:tournamentId/entries', requireDirector, function createEntry(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tid);
  if (!tournament) return res.sendError('not_found', 'Tournament not found.', undefined, 404);

  const { entryType, sectionId, members } = req.body;

  // Validate entry type matches tournament type
  if (tournament.tournament_type === 'pairs' && entryType !== 'pair') {
    return res.sendError('validation_error', 'Pairs tournament requires entryType "pair".');
  }
  if (tournament.tournament_type === 'individual' && entryType !== 'individual') {
    return res.sendError('validation_error', 'Individual tournament requires entryType "individual".');
  }
  if (entryType === 'pair' && (!members || members.length !== 2)) {
    return res.sendError('validation_error', 'Pair entries must have exactly 2 members.');
  }
  if (entryType === 'individual' && (!members || members.length !== 1)) {
    return res.sendError('validation_error', 'Individual entries must have exactly 1 member.');
  }

  const sid = sectionId ? parseInt(sectionId.replace('s_', '')) : null;

  // Assign entry number
  const count = db.prepare(
    'SELECT COUNT(*) as c FROM entries WHERE tournament_id = ? AND deleted_at IS NULL'
  ).get(tid).c;
  const entryNumber = count + 1;

  // Build display name from player names
  const playerIds = members.map(m => parseInt(m.playerId.replace('pl_', '')));
  const playerNames = playerIds.map(pid => {
    const p = db.prepare('SELECT full_name FROM players WHERE id = ?').get(pid);
    return p ? p.full_name : `Player ${pid}`;
  });
  const displayName = playerNames.join(' / ');

  const insertEntry = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO entries (tournament_id, section_id, entry_type, entry_number, display_name, registration_status, check_in_status)
      VALUES (?, ?, ?, ?, ?, 'registered', 'not_checked_in')
    `).run(tid, sid, entryType, entryNumber, displayName);

    const entryId = result.lastInsertRowid;

    for (const member of members) {
      const pid = parseInt(member.playerId.replace('pl_', ''));
      db.prepare(`
        INSERT INTO entry_members (entry_id, player_id, member_order, is_primary_contact)
        VALUES (?, ?, ?, ?)
      `).run(entryId, pid, member.memberOrder || 1, member.isPrimaryContact ? 1 : 0);
    }

    return entryId;
  });

  const entryId = insertEntry();
  return res.sendData({
    entryId: `e_${entryId}`,
    entryType,
    entryNumber,
    registrationStatus: 'registered',
    checkInStatus: 'not_checked_in'
  }, 201);
});

// GET /tournaments/:tournamentId/entries
router.get('/:tournamentId/entries', function listEntries(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const { sectionId, registrationStatus, checkInStatus, entryType } = req.query;

  let query = 'SELECT * FROM entries WHERE tournament_id = ? AND deleted_at IS NULL';
  const params = [tid];

  if (sectionId) { query += ' AND section_id = ?'; params.push(parseInt(sectionId.replace('s_', ''))); }
  if (registrationStatus) { query += ' AND registration_status = ?'; params.push(registrationStatus); }
  if (checkInStatus) { query += ' AND check_in_status = ?'; params.push(checkInStatus); }
  if (entryType) { query += ' AND entry_type = ?'; params.push(entryType); }
  query += ' ORDER BY entry_number';

  const rows = db.prepare(query).all(...params);
  return res.sendData(rows.map(r => formatEntry(r, getEntryMembers(db, r.id))));
});

// GET /tournaments/:tournamentId/entries/:entryId
router.get('/:tournamentId/entries/:entryId', function getEntry(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));
  const row = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!row) return res.sendError('not_found', 'Entry not found.', undefined, 404);
  return res.sendData(formatEntry(row, getEntryMembers(db, eid)));
});

// PATCH /tournaments/:tournamentId/entries/:entryId
router.patch('/:tournamentId/entries/:entryId', requireDirector, function updateEntry(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));
  const row = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!row) return res.sendError('not_found', 'Entry not found.', undefined, 404);

  const sets = [];
  const values = [];
  if (req.body.displayName !== undefined) { sets.push('display_name = ?'); values.push(req.body.displayName); }
  if (req.body.notes !== undefined) { sets.push('notes = ?'); values.push(req.body.notes); }
  if (sets.length === 0) return res.sendError('validation_error', 'No valid fields to update.');

  values.push(eid);
  db.prepare(`UPDATE entries SET ${sets.join(', ')} WHERE id = ?`).run(...values);

  const updated = db.prepare('SELECT * FROM entries WHERE id = ?').get(eid);
  return res.sendData(formatEntry(updated, getEntryMembers(db, eid)));
});

// DELETE /tournaments/:tournamentId/entries/:entryId
router.delete('/:tournamentId/entries/:entryId', requireDirector, function deleteEntry(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));
  const row = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!row) return res.sendError('not_found', 'Entry not found.', undefined, 404);

  db.prepare("UPDATE entries SET deleted_at = datetime('now') WHERE id = ?").run(eid);
  return res.sendData({ entryId: `e_${eid}`, deleted: true });
});

// GET /tournaments/:tournamentId/entries/:entryId/members
router.get('/:tournamentId/entries/:entryId/members', function getEntryMembersRoute(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));
  const row = db.prepare('SELECT * FROM entries WHERE id = ? AND tournament_id = ? AND deleted_at IS NULL').get(eid, tid);
  if (!row) return res.sendError('not_found', 'Entry not found.', undefined, 404);
  return res.sendData(getEntryMembers(db, eid));
});

// GET /tournaments/:tournamentId/entries/:entryId/scorecard
router.get('/:tournamentId/entries/:entryId/scorecard', function getScorecard(req, res) {
  const db = getDb();
  const tid = parseInt(req.params.tournamentId.replace('t_', ''));
  const eid = parseInt(req.params.entryId.replace('e_', ''));

  const results = db.prepare(`
    SELECT br.*, brem.seat, brem.compass_group, brem.score_direction
    FROM board_result_entry_mappings brem
    JOIN board_results br ON br.id = brem.board_result_id
    WHERE brem.entry_id = ? AND br.tournament_id = ?
    ORDER BY br.round_number, br.board_number
  `).all(eid, tid);

  return res.sendData(results.map(r => ({
    roundNumber: r.round_number,
    tableNumber: r.table_number,
    boardNumber: r.board_number,
    seat: r.seat,
    compassGroup: r.compass_group,
    contractLevel: r.contract_level,
    contractStrain: r.contract_strain,
    doubledState: r.doubled_state,
    declarerDirection: r.declarer_direction,
    trickDelta: r.trick_delta,
    calculatedRawScore: r.calculated_raw_score,
    status: r.status
  })));
});

module.exports = router;
