// Creates or selects a RunningDummy tournament and drives it hand by hand.
// Run: node scripts/run-random-tournament.js [numberOfPlayers]

const readline = require('readline');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const API_URL = `${BASE_URL}/api/v1`;
const DIRECTOR_TOKEN = process.env.DIRECTOR_TOKEN;
const DEFAULT_HANDS = 21;
const STRAINS = ['C', 'D', 'H', 'S', 'N'];
const DOUBLES = ['undoubled', 'doubled', 'redoubled'];
const DIRECTIONS = ['N', 'S', 'E', 'W'];

function createPrompt() {
  return readline.createInterface({ input: process.stdin, output: process.stdout });
}

function ask(prompt, rl) {
  return new Promise(resolve => rl.question(prompt, answer => resolve(answer.trim())));
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function shuffle(items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}

async function api(path, options = {}) {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(DIRECTOR_TOKEN ? { Authorization: `Bearer ${DIRECTOR_TOKEN}` } : {}),
      ...(options.headers || {})
    }
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path}: ${body.error?.message || response.statusText}`);
  }
  return body.data;
}

function jsonBody(body) {
  return { method: 'POST', body: JSON.stringify(body) };
}

function validateScoreTarget(targetScore) {
  if (!Number.isInteger(targetScore)) return false;
  return targetScore >= -3000 && targetScore <= 3000;
}

function calculateRawScore(level, strain, doubledState, declarerDirection, trickDelta) {
  const isNs = declarerDirection === 'N' || declarerDirection === 'S';
  const perTrick = strain === 'C' || strain === 'D' ? 20 : 30;
  let score;

  if (trickDelta >= 0) {
    let trickScore = level * perTrick + (strain === 'N' ? 10 : 0);
    if (doubledState === 'doubled') trickScore = level * perTrick * 2 + (strain === 'N' ? 20 : 0);
    if (doubledState === 'redoubled') trickScore = level * perTrick * 4 + (strain === 'N' ? 40 : 0);
    const bonus = trickScore >= 100 ? 300 : 50;
    const slamBonus = level === 6 ? 500 : level === 7 ? 1000 : 0;
    const insult = doubledState === 'doubled' ? 50 : doubledState === 'redoubled' ? 100 : 0;
    const overtrickValue = doubledState === 'undoubled' ? perTrick : doubledState === 'doubled' ? 100 : 200;
    score = trickScore + bonus + slamBonus + insult + trickDelta * overtrickValue;
  } else {
    const down = -trickDelta;
    if (doubledState === 'undoubled') score = down * 50;
    else if (doubledState === 'doubled') score = down === 1 ? 100 : down === 2 ? 300 : 300 + (down - 2) * 300;
    else score = down === 1 ? 200 : down === 2 ? 600 : 600 + (down - 2) * 600;
    score = -score;
  }

  return isNs ? score : -score;
}

function findContractForScore(targetScore) {
  if (!validateScoreTarget(targetScore)) return null;
  const candidates = [];
  for (let level = 1; level <= 7; level++) {
    for (const strain of STRAINS) {
      for (const doubledState of DOUBLES) {
        for (const declarerDirection of DIRECTIONS) {
          for (let trickDelta = -(level + 6); trickDelta <= 7 - level; trickDelta++) {
            if (calculateRawScore(level, strain, doubledState, declarerDirection, trickDelta) === targetScore) {
              candidates.push({ contractLevel: level, contractStrain: strain, doubledState, declarerDirection, trickDelta });
            }
          }
        }
      }
    }
  }
  return candidates.length ? randomItem(candidates) : null;
}

async function selectTournament(rl, tournaments) {
  console.log('\nExisting tournaments:');
  tournaments.forEach((tournament, index) => {
    console.log(`  ${index + 1}. ${tournament.name} (${tournament.tournamentId}, ${tournament.tournamentType})`);
  });
  const answer = await ask('Choose a number, or press Enter to create a new running-dummy tournament: ', rl);
  if (!answer) {
    const name = await ask('New tournament name: ', rl);
    const formatAnswer = (await ask('Scoring format [duplicate/simpairs] (default duplicate): ', rl)).toLowerCase();
    if (formatAnswer && !['duplicate', 'simpairs'].includes(formatAnswer)) {
      throw new Error('Scoring format must be "duplicate" or "simpairs".');
    }
    const scoringFormat = formatAnswer || 'duplicate';
    const simPairs = scoringFormat === 'simpairs' ? await chooseSimPairsTournament() : null;
    const tournament = await api('/tournaments', jsonBody({
      name: name || `Random test ${new Date().toISOString()}`,
      tournamentType: 'running-dummy',
      scoringFormat,
      ...(simPairs ? { simPairsTournamentId: simPairs.id } : {}),
      boardsPerRound: 1,
      numberOfRounds: 1,
      totalBoards: DEFAULT_HANDS,
      confirmationRequired: false,
      liveStandingsVisible: true
    }));
    return { tournament, simPairs };
  }
  const selected = tournaments[Number(answer) - 1];
  if (!selected) throw new Error('Invalid tournament selection.');
  if (selected.tournamentType !== 'running-dummy') {
    throw new Error('This script currently supports running-dummy tournaments only.');
  }
  return { tournament: selected, simPairs: null };
}

async function chooseRandomPlayers(playerCount) {
  const players = await api('/players');
  const activePlayers = players.filter(player => player.isActive);
  if (activePlayers.length < playerCount) {
    throw new Error(`Only ${activePlayers.length} active players are available; ${playerCount} requested.`);
  }
  return shuffle(activePlayers).slice(0, playerCount);
}

async function registerAndCheckIn(tournament, players) {
  const entries = [];
  for (const player of players) {
    const entry = await api(`/tournaments/${tournament.tournamentId}/entries`, jsonBody({
      entryType: 'individual',
      members: [{ playerId: player.playerId, memberOrder: 1, isPrimaryContact: true }]
    }));
    await api(`/tournaments/${tournament.tournamentId}/director/check-in`, jsonBody({ entryId: entry.entryId }));
    entries.push(entry);
  }
  return entries;
}

async function chooseSimPairsTournament(rl) {
  const simPairs = await api('/sim-pairs');
  if (!simPairs.length) throw new Error('No stored SimPairs scoring data exists in the database. Import a SimPairs tournament first.');
  if (process.env.SIM_PAIRS_ID) {
    const selected = simPairs.find(item => item.id === process.env.SIM_PAIRS_ID || item.id === `sp_${process.env.SIM_PAIRS_ID}`);
    if (!selected) throw new Error(`SIM_PAIRS_ID ${process.env.SIM_PAIRS_ID} was not found.`);
    return selected;
  }
  const selected = randomItem(simPairs);
  console.log(`\nUsing random stored scoring: ${selected.name}`);
  return selected;
}

function pairKey(first, second) {
  return [first, second].sort().join('|');
}

function addPairCount(pairCounts, first, second) {
  if (first === second) return;
  const key = pairKey(first, second);
  pairCounts[key] = (pairCounts[key] || 0) + 1;
}

function assignmentPairs(tables) {
  const pairs = [];
  for (const table of tables) {
    const ns = table.seats.filter(seat => seat.seat === 'N' || seat.seat === 'S').map(seat => seat.entryId);
    const ew = table.seats.filter(seat => seat.seat === 'E' || seat.seat === 'W').map(seat => seat.entryId);
    if (table.dummyEntryId) {
      const realPlayers = table.seats.filter(seat => seat.entryId && seat.entryId !== table.dummyEntryId).map(seat => seat.entryId);
      for (let index = 0; index < realPlayers.length; index++) {
        for (let other = index + 1; other < realPlayers.length; other++) pairs.push([realPlayers[index], realPlayers[other]]);
      }
    } else {
      if (ns.length === 2) pairs.push([ns[0], ns[1]]);
      if (ew.length === 2) pairs.push([ew[0], ew[1]]);
    }
  }
  return pairs;
}

function candidateScore(tables, pairCounts, dummyCounts) {
  const nextPairs = JSON.parse(JSON.stringify(pairCounts));
  const nextDummies = { ...dummyCounts };
  for (const table of tables) {
    if (table.dummyEntryId) nextDummies[table.dummyEntryId] = (nextDummies[table.dummyEntryId] || 0) + 1;
  }
  for (const [first, second] of assignmentPairs(tables)) addPairCount(nextPairs, first, second);
  const pairValues = Object.values(nextPairs);
  const dummyValues = Object.values(nextDummies);
  const pairSpread = pairValues.length ? Math.max(...pairValues) - Math.min(...pairValues) : 0;
  const dummySpread = dummyValues.length ? Math.max(...dummyValues) - Math.min(...dummyValues) : 0;
  return pairSpread * 10 + dummySpread;
}

function createHandAssignment(entries, handNumber, pairCounts, dummyCounts) {
  const entryIds = entries.map(entry => entry.entryId);
  const candidates = [];
  for (const dummyEntryId of shuffle(entryIds)) {
    const remaining = shuffle(entryIds.filter(entryId => entryId !== dummyEntryId));
    const realPair = remaining.slice(0, 2);
    const fullPlayers = remaining.slice(2);
    const fullPairs = [fullPlayers.slice(0, 2), fullPlayers.slice(2, 4)];
    const dummyTableNumber = handNumber % 2 === 1 ? 1 : 2;
    const fullTableNumber = dummyTableNumber === 1 ? 2 : 1;
    const dummyTable = {
      tableNumber: dummyTableNumber,
      dummyEntryId,
      seats: [
        { seat: 'N', entryId: dummyEntryId },
        { seat: 'S', entryId: null },
        { seat: 'E', entryId: realPair[0] },
        { seat: 'W', entryId: realPair[1] }
      ]
    };
    const fullTable = {
      tableNumber: fullTableNumber,
      seats: [
        { seat: 'N', entryId: fullPairs[0][0] },
        { seat: 'S', entryId: fullPairs[0][1] },
        { seat: 'E', entryId: fullPairs[1][0] },
        { seat: 'W', entryId: fullPairs[1][1] }
      ]
    };
    const tables = [dummyTable, fullTable];
    candidates.push({ tables, score: candidateScore(tables, pairCounts, dummyCounts) });
  }
  const bestScore = Math.min(...candidates.map(candidate => candidate.score));
  return randomItem(candidates.filter(candidate => candidate.score === bestScore)).tables;
}

function printAssignment(handNumber, tables, entries) {
  const names = Object.fromEntries(entries.map(entry => [entry.entryId, entry.displayName || entry.entryId]));
  console.log(`\nHand ${handNumber} assignment:`);
  for (const table of tables) {
    const partner = table.dummyEntryId
      ? names[table.seats.find(seat => seat.entryId !== table.dummyEntryId).entryId]
      : `${names[table.seats[0].entryId]} / ${names[table.seats[1].entryId]}`;
    console.log(`  Table ${table.tableNumber}${table.dummyEntryId ? ` (dummy: ${names[table.dummyEntryId]})` : ''}: ${partner}`);
    for (const seat of table.seats) console.log(`    ${seat.entryId ? names[seat.entryId] : 'Vacant dummy seat'} -> ${seat.seat}${seat.entryId === table.dummyEntryId ? ' (dummy)' : ''}`);
  }
}

function handTablesForNumber(tables, handNumber) {
  const dummyTable = tables.find(table => table.dummyEntryId);
  const fullTable = tables.find(table => !table.dummyEntryId);
  const dummyTableNumber = handNumber % 2 === 1 ? 1 : 2;
  return [
    { ...dummyTable, tableNumber: dummyTableNumber, seats: dummyTable.seats },
    { ...fullTable, tableNumber: dummyTableNumber === 1 ? 2 : 1, seats: fullTable.seats }
  ];
}

async function publishHandAssignment(tournament, handNumber, tables) {
  const boardNumber = handNumber;
  const assignment = tables.map(table => ({
    tableNumber: table.tableNumber,
    seats: table.seats
  }));
  await api(`/tournaments/${tournament.tournamentId}/movement/hands`, jsonBody({
    handNumber, boardNumber, tables: assignment
  }));
}

async function submitHand(tournament, simPairs, handNumber, tables, scoreCache) {
  const boardNumber = handNumber;
  await publishHandAssignment(tournament, handNumber, tables);
  await api(`/tournaments/${tournament.tournamentId}/rounds/${handNumber}/open`, jsonBody({}));
  if (!scoreCache.has(boardNumber)) {
    const board = await api(`/sim-pairs/${simPairs.id}/boards/${boardNumber}`);
    const normalScores = [...board.frequencies]
      .sort((a, b) => b.frequency - a.frequency)
      .slice(0, 5)
      .filter(row => findContractForScore(row.score));
    if (!normalScores.length) throw new Error(`No playable score among the five most frequent scores for hand ${boardNumber}.`);
    scoreCache.set(boardNumber, normalScores);
  }

  for (const table of tables) {
    const storedScore = randomItem(scoreCache.get(boardNumber));
    const contract = findContractForScore(storedScore.score);
    const result = await api(`/tournaments/${tournament.tournamentId}/board-results`, jsonBody({
      roundNumber: handNumber,
      tableNumber: table.tableNumber,
      boardNumber,
      ...contract
    }));
    if (result.status === 'pending_confirmation') {
      await api(`/tournaments/${tournament.tournamentId}/board-results/${result.boardResultId}/confirm`, jsonBody({}));
    }
    console.log(`  Table ${table.tableNumber}: score ${storedScore.score}`);
  }
  await api(`/tournaments/${tournament.tournamentId}/rounds/${handNumber}/close`, jsonBody({}));
}

async function runHands(tournament, simPairs, entries, totalHands, stepwise, rl) {
  const scoreCache = new Map();
  const pairCounts = {};
  const dummyCounts = {};
  let handNumber = 1;
  while (handNumber <= totalHands) {
    const blockSize = Math.min(4 + Math.floor(Math.random() * 2), totalHands - handNumber + 1);
    const tables = createHandAssignment(entries, handNumber, pairCounts, dummyCounts);
    for (const table of tables) {
      if (table.dummyEntryId) dummyCounts[table.dummyEntryId] = (dummyCounts[table.dummyEntryId] || 0) + 1;
      for (const [first, second] of assignmentPairs([table])) addPairCount(pairCounts, first, second);
    }
    console.log(`\nNext assignment will be used for ${blockSize} hands.`);
    for (let blockHand = 0; blockHand < blockSize; blockHand++, handNumber++) {
      const handTables = handTablesForNumber(tables, handNumber);
      printAssignment(handNumber, handTables, entries);
      for (const table of handTables) delete table.dummyEntryId;
      await submitHand(tournament, simPairs, handNumber, handTables, scoreCache);
      if (handNumber < totalHands && blockHand + 1 < blockSize) {
        await publishHandAssignment(tournament, handNumber + 1, handTablesForNumber(tables, handNumber + 1));
      }
      if (stepwise && handNumber < totalHands) await ask(`Hand ${handNumber} complete. Press Enter for the next hand: `, rl);
    }
    if (handNumber <= totalHands) await ask('Block complete. Players must take their new positions before continuing. Press Enter: ', rl);
  }
}

async function main() {
  if (!DIRECTOR_TOKEN) throw new Error('Set DIRECTOR_TOKEN to a valid director token before running this script.');
  const rl = createPrompt();
  try {
    const requestedPlayers = Number(process.argv[2] || await ask('Number of players [7]: ', rl) || 7);
    if (requestedPlayers !== 7) throw new Error('Running-dummy tournaments require exactly 7 players.');
    const totalHands = Number(await ask(`Number of hands [${DEFAULT_HANDS}]: `, rl) || DEFAULT_HANDS);
    if (!Number.isInteger(totalHands) || totalHands < 1) throw new Error('Number of hands must be a positive integer.');
    const mode = (await ask('Run stepwise, one hand at a time? [y/N]: ', rl)).toLowerCase();
    const stepwise = mode === 'y' || mode === 'yes';
    const tournaments = await api('/tournaments');
    const selection = await selectTournament(rl, tournaments);
    const tournament = selection.tournament;
    const existingEntries = await api(`/tournaments/${tournament.tournamentId}/entries`);
    const existingResults = await api(`/tournaments/${tournament.tournamentId}/board-results`);
    if (existingResults.length) {
      throw new Error(`Tournament ${tournament.tournamentId} already has entered hands; choose an empty tournament for hand-by-hand mode.`);
    }
    let entries = existingEntries;
    if (entries.length) {
      if (entries.length !== requestedPlayers) {
        throw new Error(`Tournament ${tournament.tournamentId} has ${entries.length} entries; expected ${requestedPlayers}.`);
      }
      console.log(`Reusing ${entries.length} existing entries.`);
      for (const entry of entries) {
        await api(`/tournaments/${tournament.tournamentId}/director/check-in`, jsonBody({ entryId: entry.entryId }));
      }
    } else {
      const players = await chooseRandomPlayers(requestedPlayers);
      console.log(`Selected players: ${players.map(player => player.fullName).join(', ')}`);
      entries = await registerAndCheckIn(tournament, players);
    }
    const simPairs = selection.simPairs || await chooseSimPairsTournament(rl);
    if (simPairs.totalBoards && totalHands > simPairs.totalBoards) {
      throw new Error(`The selected SimPairs tournament contains ${simPairs.totalBoards} hands; ${totalHands} requested.`);
    }
    await runHands(tournament, simPairs, entries, totalHands, stepwise, rl);
    console.log(`\nCompleted tournament ${tournament.tournamentId}: ${tournament.name}`);
  } finally {
    rl.close();
  }
}

main().catch(error => {
  console.error(`\nError: ${error.message}`);
  process.exitCode = 1;
});