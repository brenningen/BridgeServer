// src/routes/robber.js
// Robber bridge score calculator — stateless, no DB required (client stores state).

const express = require('express');
const router = express.Router();

// POST /api/v1/robber/score
// Body: { level, strain, doubled, declarer, tricksMade, declarerVulnerable }
// Returns: { nsScore, ewScore, contractStr, resultStr }
router.post('/score', function calcRobberScore(req, res) {
  const { level, strain, doubled = 'undoubled', declarer, tricksMade, declarerVulnerable } = req.body;

  // Passed-out board
  if (level === 0 || level === '0') {
    return res.sendData({ nsScore: 0, ewScore: 0, contractStr: 'All pass', resultStr: '' });
  }

  const lvl    = parseInt(level);
  const tricks = parseInt(tricksMade);

  if (!lvl || lvl < 1 || lvl > 7)                              return res.sendError('validation_error', 'level must be 1–7 or 0 (all pass)');
  if (!['C','D','H','S','N'].includes(strain))                  return res.sendError('validation_error', 'Invalid strain');
  if (!['undoubled','doubled','redoubled'].includes(doubled))   return res.sendError('validation_error', 'Invalid doubled');
  if (!['N','S','E','W'].includes(declarer))                    return res.sendError('validation_error', 'Invalid declarer');
  if (isNaN(tricks) || tricks < 0 || tricks > 13)              return res.sendError('validation_error', 'tricksMade must be 0–13');

  const isNS       = declarer === 'N' || declarer === 'S';
  const vul        = !!declarerVulnerable;
  const trickDelta = tricks - (lvl + 6);

  const score = trickDelta >= 0
    ? calcMade(lvl, strain, doubled, trickDelta, vul)
    : -calcDown(doubled, -trickDelta, vul);

  const nsScore = isNS ? score : -score;

  const sym = { C: '♣', D: '♦', H: '♥', S: '♠', N: 'NT' };
  const dbl = doubled === 'doubled' ? 'X' : doubled === 'redoubled' ? 'XX' : '';
  const contractStr = `${lvl}${sym[strain]}${dbl}`;
  const resultStr   = trickDelta === 0 ? '=' : trickDelta > 0 ? `+${trickDelta}` : `${trickDelta}`;

  return res.sendData({ nsScore, ewScore: -nsScore, contractStr, resultStr });
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function tv(strain) { return strain === 'C' || strain === 'D' ? 20 : 30; }

function calcMade(lvl, strain, doubled, overtricks, vul) {
  // Trick score (below the line)
  let ts = lvl * tv(strain) + (strain === 'N' ? 10 : 0); // NT first-trick bonus
  if (doubled === 'doubled')   ts *= 2;
  if (doubled === 'redoubled') ts *= 4;

  const isGame = ts >= 100;
  let bonus = isGame ? (vul ? 500 : 300) : 50;
  if (lvl === 6) bonus += vul ? 750  : 500;
  if (lvl === 7) bonus += vul ? 1500 : 1000;

  const insult = doubled === 'doubled' ? 50 : doubled === 'redoubled' ? 100 : 0;

  let ot = 0;
  if (doubled === 'undoubled')   ot = overtricks * tv(strain);
  else if (doubled === 'doubled')  ot = overtricks * (vul ? 200 : 100);
  else                             ot = overtricks * (vul ? 400 : 200);

  return ts + bonus + insult + ot;
}

function calcDown(doubled, down, vul) {
  if (doubled === 'undoubled') return down * (vul ? 100 : 50);
  if (doubled === 'doubled') {
    return vul
      ? 200 + (down - 1) * 300
      : (down <= 3 ? 100 + (down - 1) * 200 : 500 + (down - 3) * 300);
  }
  // redoubled
  return vul
    ? 400 + (down - 1) * 600
    : (down <= 3 ? 200 + (down - 1) * 400 : 1000 + (down - 3) * 600);
}

module.exports = router;
