const { broadcast } = require('../realtime/events');

function autoAdvanceRound(db, tournamentId, roundNumber) {
  const round = db.prepare(
    "SELECT * FROM rounds WHERE tournament_id = ? AND round_number = ? AND status = 'open'"
  ).get(tournamentId, roundNumber);
  if (!round) return null;

  const assignments = db.prepare(
    'SELECT table_number, board_start, board_end FROM table_assignments WHERE round_id = ?'
  ).all(round.id);
  if (assignments.length === 0) return null;

  for (const assignment of assignments) {
    for (let boardNumber = assignment.board_start; boardNumber <= assignment.board_end; boardNumber++) {
      const result = db.prepare(`
        SELECT id FROM board_results
        WHERE tournament_id = ? AND round_number = ? AND table_number = ? AND board_number = ?
          AND status IN ('confirmed', 'adjusted')
        LIMIT 1
      `).get(tournamentId, roundNumber, assignment.table_number, boardNumber);
      if (!result) return null;
    }
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE rounds SET status = 'closed', closed_at = ? WHERE id = ?").run(now, round.id);
  broadcast(`t_${tournamentId}`, 'round.closed', { roundNumber, automatic: true });

  const nextRound = db.prepare(
    "SELECT * FROM rounds WHERE tournament_id = ? AND round_number > ? AND status = 'scheduled' ORDER BY round_number LIMIT 1"
  ).get(tournamentId, roundNumber);
  if (!nextRound) return { roundNumber, nextRoundNumber: null };

  db.prepare(`
    UPDATE rounds
    SET status = 'open', opened_at = ?, timer_started_at = ?, timer_duration_seconds = NULL
    WHERE id = ?
  `).run(now, now, nextRound.id);
  db.prepare("UPDATE tournaments SET status = 'in_progress' WHERE id = ?").run(tournamentId);
  broadcast(`t_${tournamentId}`, 'round.opened', {
    roundNumber: nextRound.round_number,
    automatic: true
  });

  return { roundNumber, nextRoundNumber: nextRound.round_number };
}

module.exports = { autoAdvanceRound };