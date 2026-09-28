// src/services/scoring.js
// Calculates raw bridge scores from contract parameters.

// Standard duplicate vulnerability, repeating every 16 boards.
const VULNERABILITY_CYCLE = ['None', 'NS', 'EW', 'Both', 'NS', 'EW', 'Both', 'None',
  'EW', 'Both', 'None', 'NS', 'Both', 'None', 'NS', 'EW'];

function getBoardVulnerability(boardNumber) {
  const n = parseInt(boardNumber);
  if (!(n >= 1)) return 'None';
  return VULNERABILITY_CYCLE[(n - 1) % 16];
}

function isDeclarerVulnerable(boardNumber, declarerDirection) {
  const vul = getBoardVulnerability(boardNumber);
  const side = declarerDirection === 'N' || declarerDirection === 'S' ? 'NS' : 'EW';
  return vul === 'Both' || vul === side;
}

// Returns the raw score for NS given contract details.
// trickDelta: tricks made minus tricks bid (positive = made, negative = down)
// boardNumber decides vulnerability; without it the board is scored non-vulnerable.
function calculateRawScore(contractLevel, contractStrain, doubledState, declarerDirection, trickDelta, boardNumber) {
  const isNS = declarerDirection === 'N' || declarerDirection === 'S';
  const vulnerable = isDeclarerVulnerable(boardNumber, declarerDirection);
  const doubled = doubledState || 'undoubled';

  let score = 0;

  if (trickDelta >= 0) {
    // Contract made
    score = calculateMadeScore(contractLevel, contractStrain, doubled, trickDelta, vulnerable);
  } else {
    // Contract down
    score = -calculateDownScore(doubled, -trickDelta, vulnerable);
  }

  // score is positive = declarer side wins that many points
  // If NS declared, positive score = NS score; if EW declared, positive score = EW score
  const nsScore = isNS ? score : -score;
  return nsScore;
}

function calculateMadeScore(level, strain, doubled, overtricks, vulnerable) {
  const perTrick = strainTrickValue(strain);
  const isNT = strain === 'N';

  let trickScore = 0;
  if (doubled === 'undoubled') {
    trickScore = level * perTrick;
    if (isNT) trickScore += 10; // extra 10 for NT
  } else if (doubled === 'doubled') {
    trickScore = level * perTrick * 2;
    if (isNT) trickScore += 20;
  } else {
    // redoubled
    trickScore = level * perTrick * 4;
    if (isNT) trickScore += 40;
  }

  const isGameLevel = trickScore >= 100;

  let bonus = 0;
  if (isGameLevel) {
    bonus = vulnerable ? 500 : 300;
  } else {
    bonus = 50; // part score
  }

  // Slam bonus
  if (level === 6) bonus += vulnerable ? 750 : 500;
  if (level === 7) bonus += vulnerable ? 1500 : 1000;

  // Doubled/redoubled insult bonus
  let insult = 0;
  if (doubled === 'doubled') insult = 50;
  if (doubled === 'redoubled') insult = 100;

  // Overtrick score
  let overtrickScore = 0;
  if (doubled === 'undoubled') {
    overtrickScore = overtricks * perTrick;
  } else if (doubled === 'doubled') {
    overtrickScore = overtricks * (vulnerable ? 200 : 100);
  } else {
    overtrickScore = overtricks * (vulnerable ? 400 : 200);
  }

  return trickScore + bonus + insult + overtrickScore;
}

function strainTrickValue(strain) {
  if (strain === 'C' || strain === 'D') return 20;
  if (strain === 'H' || strain === 'S') return 30;
  if (strain === 'N') return 30; // first trick is 40 handled separately via +10
  return 30;
}

function calculateDownScore(doubled, down, vulnerable) {
  if (doubled === 'undoubled') {
    return down * (vulnerable ? 100 : 50);
  }
  // Doubled: non-vul 100, 300, 500, then +300 each; vul 200, 500, then +300 each
  let penalty;
  if (vulnerable) {
    penalty = 200 + (down - 1) * 300;
  } else {
    penalty = down === 1 ? 100 : down === 2 ? 300 : 500 + (down - 3) * 300;
  }
  return doubled === 'redoubled' ? penalty * 2 : penalty;
}

// Calculate matchpoints for a set of NS scores on the same board.
// scores: array of { boardResultId, nsScore }
// Returns array of { boardResultId, nsMatchpoints, ewMatchpoints }
function calculateMatchpoints(scores) {
  const results = scores.map(s => ({
    boardResultId: s.boardResultId,
    nsMatchpoints: 0,
    ewMatchpoints: 0,
    nsScore: s.nsScore
  }));

  for (let i = 0; i < results.length; i++) {
    for (let j = 0; j < results.length; j++) {
      if (i === j) continue;
      if (results[i].nsScore > results[j].nsScore) {
        results[i].nsMatchpoints += 2;
      } else if (results[i].nsScore === results[j].nsScore) {
        results[i].nsMatchpoints += 1;
      }
    }
    results[i].ewMatchpoints = (results.length - 1) * 2 - results[i].nsMatchpoints;
  }

  return results;
}

module.exports = { calculateRawScore, calculateMatchpoints, getBoardVulnerability };
