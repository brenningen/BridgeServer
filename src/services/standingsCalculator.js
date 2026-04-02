// src/services/standingsCalculator.js
// Calculates and stores standings for a tournament after each board result is confirmed.

const { getDb } = require('../db/database');
const { calculateMatchpoints } = require('./scoring');

// Recalculate standings for a tournament and return ranked rows.
function recalculateStandings(tournamentId) {
  const db = getDb();

  const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tournamentId);
  if (!tournament) throw new Error('Tournament not found');

  // Get all confirmed or adjusted board results
  const boardResults = db.prepare(`
    SELECT br.*, GROUP_CONCAT(brem.entry_id || ':' || brem.compass_group || ':' || brem.score_direction, '|') as mappings
    FROM board_results br
    LEFT JOIN board_result_entry_mappings brem ON brem.board_result_id = br.id
    WHERE br.tournament_id = ? AND br.status IN ('confirmed', 'adjusted')
    GROUP BY br.id
  `).all(tournamentId);

  // Group by board number to compute matchpoints
  const byBoard = {};
  for (const br of boardResults) {
    const key = `${br.round_number}-${br.board_number}`;
    if (!byBoard[key]) byBoard[key] = [];
    byBoard[key].push(br);
  }

  // Accumulate matchpoints per entry
  const entryMatchpoints = {};
  const entryBoardsCounted = {};

  for (const [, brs] of Object.entries(byBoard)) {
    const scores = brs.map(br => ({
      boardResultId: br.id,
      nsScore: br.assigned_ns_score !== null ? br.assigned_ns_score : br.calculated_raw_score,
      mappings: br.mappings
    }));

    const mpResults = calculateMatchpoints(scores);

    for (const mpResult of mpResults) {
      const br = brs.find(b => b.id === mpResult.boardResultId);
      if (!br || !br.mappings) continue;

      const mappings = br.mappings.split('|').map(m => {
        const [entryId, compassGroup, scoreDirection] = m.split(':');
        return { entryId: parseInt(entryId), compassGroup, scoreDirection };
      });

      for (const mapping of mappings) {
        const eid = mapping.entryId;
        if (!entryMatchpoints[eid]) {
          entryMatchpoints[eid] = 0;
          entryBoardsCounted[eid] = 0;
        }
        if (mapping.compassGroup === 'NS') {
          entryMatchpoints[eid] += mpResult.nsMatchpoints;
        } else {
          entryMatchpoints[eid] += mpResult.ewMatchpoints;
        }
        entryBoardsCounted[eid] += 1;
      }
    }
  }

  // Build standings rows
  const entries = db.prepare(`
    SELECT e.*, GROUP_CONCAT(p.full_name, ' / ') as member_names
    FROM entries e
    LEFT JOIN entry_members em ON em.entry_id = e.id
    LEFT JOIN players p ON p.id = em.player_id
    WHERE e.tournament_id = ? AND e.deleted_at IS NULL
    GROUP BY e.id
    ORDER BY em.member_order
  `).all(tournamentId);

  // Total possible matchpoints for percentage calculation
  const topPerEntry = {};
  for (const [key, brs] of Object.entries(byBoard)) {
    const n = brs.length;
    const top = (n - 1) * 2;
    for (const br of brs) {
      if (!br.mappings) continue;
      const mappings = br.mappings.split('|').map(m => {
        const [entryId] = m.split(':');
        return parseInt(entryId);
      });
      for (const eid of mappings) {
        if (!topPerEntry[eid]) topPerEntry[eid] = 0;
        topPerEntry[eid] += top;
      }
    }
  }

  const rows = entries.map(entry => {
    const mp = entryMatchpoints[entry.id] || 0;
    const boards = entryBoardsCounted[entry.id] || 0;
    const maxMp = topPerEntry[entry.id] || 1;
    const pct = maxMp > 0 ? Math.round((mp / maxMp) * 10000) / 100 : 0;
    const displayName = entry.display_name || entry.member_names || `Entry ${entry.entry_number}`;
    return {
      entryId: `e_${entry.id}`,
      entryType: entry.entry_type,
      entryNumber: entry.entry_number,
      displayName,
      matchpoints: mp,
      percentage: pct,
      boardsCounted: boards,
      _mp: mp
    };
  });

  // Sort by matchpoints descending
  rows.sort((a, b) => b._mp - a._mp);

  // Assign ranks (tied entries share rank)
  let rank = 1;
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && rows[i]._mp < rows[i - 1]._mp) rank = i + 1;
    rows[i].rank = rank;
    delete rows[i]._mp;
  }

  return rows;
}

module.exports = { recalculateStandings };
