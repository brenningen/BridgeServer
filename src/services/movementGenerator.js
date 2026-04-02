// src/services/movementGenerator.js
// Generates round/table/seat assignments for pairs (Mitchell) and individual tournaments.

const { getDb } = require('../db/database');

// Generate a Mitchell movement for pairs tournaments.
// entryIds: array of pair entry IDs (must be even count = number of tables * 2)
// Returns array of rounds, each with tables and seats.
function generateMitchellMovement(tournamentId, sectionId, entryIds, boardsPerRound, numberOfRounds) {
  const numTables = Math.floor(entryIds.length / 2);
  if (numTables < 2) throw new Error('Mitchell movement requires at least 4 pairs (2 tables).');

  const nsEntries = entryIds.slice(0, numTables);
  const ewEntries = entryIds.slice(numTables);

  const rounds = [];
  for (let r = 1; r <= numberOfRounds; r++) {
    const tables = [];
    for (let t = 0; t < numTables; t++) {
      // NS pairs stay at tables; EW pairs rotate
      const nsEntry = nsEntries[t];
      const ewIndex = (t + r - 1) % numTables;
      const ewEntry = ewEntries[ewIndex];

      const boardSet = ((t + r - 1) % numTables);
      const boardStart = boardSet * boardsPerRound + 1;
      const boardEnd = boardStart + boardsPerRound - 1;

      tables.push({
        tableNumber: t + 1,
        boardStart,
        boardEnd,
        seats: [
          { seat: 'N', entryId: nsEntry },
          { seat: 'S', entryId: nsEntry },
          { seat: 'E', entryId: ewEntry },
          { seat: 'W', entryId: ewEntry }
        ]
      });
    }
    rounds.push({ roundNumber: r, tables });
  }
  return rounds;
}

// Generate a simple individual movement.
// entryIds: array of individual entry IDs (must be divisible by 4 = tables * 4 players)
function generateIndividualMovement(tournamentId, sectionId, entryIds, boardsPerRound, numberOfRounds, constraints) {
  const numTables = Math.floor(entryIds.length / 4);
  if (numTables < 1) throw new Error('Individual movement requires at least 4 players (1 table).');

  // Simple rotation: each round rotate players through seats
  // This is a basic Howell-like individual movement
  const seats = ['N', 'S', 'E', 'W'];
  const rounds = [];

  // Build a round-robin-style assignment
  // Players are numbered 0..n-1
  // Fixed player 0 at table 1 seat N; rotate others
  const n = entryIds.length;

  for (let r = 1; r <= numberOfRounds; r++) {
    const tables = [];
    const usedEntries = new Set();

    for (let t = 0; t < numTables; t++) {
      const boardSet = ((t + r - 1) % numTables);
      const boardStart = boardSet * boardsPerRound + 1;
      const boardEnd = boardStart + boardsPerRound - 1;

      // Assign 4 players to this table using round-based rotation
      const tableSeatAssignments = [];
      for (let s = 0; s < 4; s++) {
        const playerIndex = (t * 4 + s + (r - 1) * 4) % n;
        const entryId = entryIds[playerIndex];
        tableSeatAssignments.push({ seat: seats[s], entryId });
      }

      tables.push({ tableNumber: t + 1, boardStart, boardEnd, seats: tableSeatAssignments });
    }
    rounds.push({ roundNumber: r, tables });
  }

  return rounds;
}

// Save generated movement to database and return summary.
function saveMovement(tournamentId, sectionId, rounds) {
  const db = getDb();

  // Delete existing rounds and assignments for this tournament/section
  const existingRounds = db.prepare(
    'SELECT id FROM rounds WHERE tournament_id = ? AND (section_id = ? OR section_id IS NULL)'
  ).all(tournamentId, sectionId);

  const deleteSeats = db.prepare('DELETE FROM table_seats WHERE table_assignment_id IN (SELECT id FROM table_assignments WHERE round_id = ?)');
  const deleteAssignments = db.prepare('DELETE FROM table_assignments WHERE round_id = ?');
  const deleteRound = db.prepare('DELETE FROM rounds WHERE id = ?');

  for (const r of existingRounds) {
    deleteSeats.run(r.id);
    deleteAssignments.run(r.id);
    deleteRound.run(r.id);
  }

  const insertRound = db.prepare(
    "INSERT INTO rounds (tournament_id, section_id, round_number, status) VALUES (?, ?, ?, 'scheduled')"
  );
  const insertAssignment = db.prepare(
    'INSERT INTO table_assignments (tournament_id, section_id, round_id, round_number, table_number, board_start, board_end) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insertSeat = db.prepare(
    'INSERT INTO table_seats (table_assignment_id, seat, player_id, entry_id) VALUES (?, ?, ?, ?)'
  );
  const getPlayerForEntry = db.prepare(
    'SELECT em.player_id FROM entry_members em WHERE em.entry_id = ? AND em.member_order = 1'
  );

  const saveAll = db.transaction(() => {
    for (const round of rounds) {
      const roundRow = insertRound.run(tournamentId, sectionId, round.roundNumber);
      const roundId = roundRow.lastInsertRowid;

      for (const table of round.tables) {
        const assignRow = insertAssignment.run(
          tournamentId, sectionId, roundId, round.roundNumber,
          table.tableNumber, table.boardStart, table.boardEnd
        );
        const assignId = assignRow.lastInsertRowid;

        for (const seat of table.seats) {
          const playerRow = getPlayerForEntry.get(seat.entryId);
          const playerId = playerRow ? playerRow.player_id : null;
          insertSeat.run(assignId, seat.seat, playerId, seat.entryId);
        }
      }
    }
  });

  saveAll();

  const tablesPerRound = rounds.length > 0 ? rounds[0].tables.length : 0;
  return { roundsGenerated: rounds.length, tablesPerRound, published: false };
}

module.exports = { generateMitchellMovement, generateIndividualMovement, saveMovement };
