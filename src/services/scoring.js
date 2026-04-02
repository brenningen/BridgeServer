// src/services/scoring.js
// Calculates raw bridge scores from contract parameters.

// Returns the raw score for NS given contract details.
// trickDelta: tricks made minus tricks bid (positive = made, negative = down)
function calculateRawScore(contractLevel, contractStrain, doubledState, declarerDirection, trickDelta) {
  const isNS = declarerDirection === 'N' || declarerDirection === 'S';
  const sign = trickDelta >= 0 ? 1 : -1;

  let score = 0;

  if (trickDelta >= 0) {
    // Contract made
    score = calculateMadeScore(contractLevel, contractStrain, doubledState, trickDelta);
  } else {
    // Contract down
    score = -calculateDownScore(contractLevel, contractStrain, doubledState, -trickDelta);
  }

  // score is positive = declarer side wins that many points
  // If NS declared, positive score = NS score; if EW declared, positive score = EW score
  const nsScore = isNS ? score : -score;
  return nsScore;
}

function calculateMadeScore(level, strain, doubled, overtricks) {
  const perTrick = strainTrickValue(strain);
  const isMinor = strain === 'C' || strain === 'D';
  const isMajor = strain === 'H' || strain === 'S';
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
    bonus = 300; // game not vulnerable (simplified - no vulnerability in this MVP)
  } else {
    bonus = 50; // part score
  }

  // Slam bonus (simplified, non-vulnerable)
  if (level === 6) bonus += 500;
  if (level === 7) bonus += 1000;

  // Doubled/redoubled insult bonus
  let insult = 0;
  if (doubled === 'doubled') insult = 50;
  if (doubled === 'redoubled') insult = 100;

  // Overtrick score
  let overtrickScore = 0;
  if (doubled === 'undoubled') {
    overtrickScore = overtricks * perTrick;
    if (isNT) overtrickScore += 0; // NT overtricks same as undoubled
  } else if (doubled === 'doubled') {
    overtrickScore = overtricks * 100; // non-vul doubled overtricks
  } else {
    overtrickScore = overtricks * 200; // non-vul redoubled overtricks
  }

  return trickScore + bonus + insult + overtrickScore;
}

function strainTrickValue(strain) {
  if (strain === 'C' || strain === 'D') return 20;
  if (strain === 'H' || strain === 'S') return 30;
  if (strain === 'N') return 30; // first trick is 40 handled separately via +10
  return 30;
}

function calculateDownScore(level, strain, doubled, down) {
  // Non-vulnerable undertricks (simplified)
  if (doubled === 'undoubled') {
    return down * 50;
  } else if (doubled === 'doubled') {
    // 100, 300, 500, 500, ...
    if (down === 1) return 100;
    if (down === 2) return 300;
    return 300 + (down - 2) * 300;
  } else {
    // redoubled
    if (down === 1) return 200;
    if (down === 2) return 600;
    return 600 + (down - 2) * 600;
  }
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

module.exports = { calculateRawScore, calculateMatchpoints };
