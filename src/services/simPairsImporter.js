// src/services/simPairsImporter.js
// Parses and imports Simultaneous Pairs reference tournament data.
// Handles ecatsbridge overall-frequencies CSV, PBN hand files, and commentary PDFs.

const https = require('https');
const http = require('http');
const { getDb } = require('../db/database');

// ─── HTTP fetch ───────────────────────────────────────────────────────────────

function fetchUrl(url) {
  // Encode any unencoded spaces or non-ASCII in the path/query (e.g. simpairs file URLs)
  const safeUrl = url.replace(/ /g, '%20');
  return new Promise((resolve, reject) => {
    const client = safeUrl.startsWith('https') ? https : http;
    const req = client.get(safeUrl, { headers: { 'User-Agent': 'BridgeServer/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const redirectUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, safeUrl).href;
        return fetchUrl(redirectUrl).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} fetching ${safeUrl}`));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), contentType: res.headers['content-type'] || '' }));
      res.on('error', reject);
    });
    req.setTimeout(20000, () => { req.destroy(new Error(`Timeout fetching ${safeUrl}`)); });
    req.on('error', reject);
  });
}

// ─── CSV parser ───────────────────────────────────────────────────────────────
// Expected columns (flexible order/names): Board, Score, Freq, FacFreq, NSMatchpoints, EWMatchpoints

function parseCsv(text) {
  const lines = text.replace(/\r/g, '').split('\n').filter(l => l.trim());
  if (lines.length < 1) throw new Error('CSV file is empty.');

  // Detect header row: if first column of line 0 is non-numeric it's a header
  const firstCols = lines[0].split(',');
  const hasHeader = isNaN(parseInt(firstCols[0].trim().replace(/^"/, '')));

  let colBoard, colScore, colFreq, colFacFreq, colNsMP, colEwMP;
  let dataStart;

  if (hasHeader) {
    const headers = firstCols.map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/[^a-z0-9]/g, '_'));
    const find = (...names) => {
      for (const name of names) {
        const i = headers.findIndex(h => h.includes(name));
        if (i >= 0) return i;
      }
      return -1;
    };
    colBoard   = find('board');
    colScore   = find('score');
    colFreq    = find('freq');
    colFacFreq = find('fac');
    colNsMP    = find('ns_m', 'nsm', 'ns_p', 'nsmatch', 'ns_match', 'ns__');
    colEwMP    = find('ew_m', 'ewm', 'ew_p', 'ewmatch', 'ew_match', 'ew__');
    dataStart  = 1;

    // Fall back to positional if required columns not identified by name
    if (colBoard < 0 || colScore < 0 || colFreq < 0) {
      [colBoard, colScore, colFreq, colFacFreq, colNsMP, colEwMP] = [0, 1, 2, 3, 4, 5];
    }
  } else {
    // Positional: Board, Score, Freq, FacFreq, NSMatchpoints, EWMatchpoints
    [colBoard, colScore, colFreq, colFacFreq, colNsMP, colEwMP] = [0, 1, 2, 3, 4, 5];
    dataStart = 0;
  }

  const rows = [];
  for (let i = dataStart; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.trim().replace(/^"|"$/g, ''));
    const boardNum = parseInt(cols[colBoard]);
    const score    = parseInt(cols[colScore]);
    const freq     = parseInt(cols[colFreq]);
    if (isNaN(boardNum) || isNaN(score) || isNaN(freq)) continue;

    rows.push({
      boardNumber:   boardNum,
      score,
      frequency:     freq,
      facFreq:       colFacFreq >= 0 && cols[colFacFreq] ? parseFloat(cols[colFacFreq]) || null : null,
      nsMatchpoints: colNsMP    >= 0 && cols[colNsMP]    ? parseFloat(cols[colNsMP])    || null : null,
      ewMatchpoints: colEwMP    >= 0 && cols[colEwMP]    ? parseFloat(cols[colEwMP])    || null : null,
    });
  }

  if (rows.length === 0) throw new Error('CSV contained no valid data rows.');
  return rows;
}

// ─── PBN parser ───────────────────────────────────────────────────────────────

const HCP_VALUES = { A: 4, K: 3, Q: 2, J: 1 };

// Clockwise seat order starting from each dealer
const SEAT_ORDER = {
  N: ['N', 'E', 'S', 'W'],
  E: ['E', 'S', 'W', 'N'],
  S: ['S', 'W', 'N', 'E'],
  W: ['W', 'N', 'E', 'S'],
};

function handHcp(handStr) {
  return [...handStr].reduce((sum, c) => sum + (HCP_VALUES[c] || 0), 0);
}

// Parse OptimumResultTable lines into { N:{S,H,D,C,NT}, E:{...}, S:{...}, W:{...} }
function parseMakeableContracts(record) {
  const contracts = {};
  let inTable = false;
  for (const line of record.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('%')) continue;
    if (t.startsWith('[')) {
      inTable = /^\[OptimumResultTable\b/i.test(t);
      continue;
    }
    if (!inTable) continue;
    // Data line: "N  S  1" or "N NT  9"
    const m = t.match(/^([NESW])\s+(S|H|D|C|NT)\s+(\d+)/i);
    if (!m) continue;
    const dir  = m[1].toUpperCase();
    const denom = m[2].toUpperCase();
    const tricks = parseInt(m[3]);
    if (!contracts[dir]) contracts[dir] = {};
    contracts[dir][denom] = tricks;
  }
  return Object.keys(contracts).length ? contracts : null;
}

function parsePbn(text) {
  const boards = {};
  // Split into records by blank lines
  const records = text.split(/\n\s*\n/);

  for (const record of records) {
    const tags = {};
    for (const line of record.split('\n')) {
      if (line.trim().startsWith('%') || !line.trim()) continue;
      const m = line.match(/^\[(\w+)\s+"([^"]*)"\]/);
      if (m) tags[m[1].toLowerCase()] = m[2];
    }

    if (!tags.board) continue;
    const boardNum = parseInt(tags.board);
    if (isNaN(boardNum)) continue;

    let hcpByDir = {};
    if (tags.deal) {
      const colonIdx = tags.deal.indexOf(':');
      const dealerChar = colonIdx >= 0 ? tags.deal[0].toUpperCase() : (tags.dealer || 'N').toUpperCase();
      const handsStr = colonIdx >= 0 ? tags.deal.slice(colonIdx + 1) : tags.deal;
      const hands = handsStr.trim().split(/\s+/);
      const order = SEAT_ORDER[dealerChar] || SEAT_ORDER['N'];
      for (let i = 0; i < order.length && i < hands.length; i++) {
        hcpByDir[order[i]] = handHcp(hands[i]);
      }
    }

    const makeable = parseMakeableContracts(record);

    boards[boardNum] = {
      boardNumber:       boardNum,
      dealer:            (tags.dealer || '').toUpperCase() || null,
      vulnerability:     tags.vulnerable || null,
      dealString:        tags.deal || null,
      hcpNorth:          hcpByDir['N'] ?? null,
      hcpEast:           hcpByDir['E'] ?? null,
      hcpSouth:          hcpByDir['S'] ?? null,
      hcpWest:           hcpByDir['W'] ?? null,
      makeableContracts: makeable ? JSON.stringify(makeable) : null,
    };
  }

  return Object.values(boards);
}

// ─── PDF commentary extractor ─────────────────────────────────────────────────

async function extractCommentaryFromPdf(buffer) {
  const pdfParse = require('pdf-parse');
  let data;
  try {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('pdf-parse timeout')), 15000);
    });
    data = await Promise.race([pdfParse(buffer), timeout]);
    clearTimeout(timer);
  } catch (err) {
    console.error(`[simPairs] PDF parse failed: ${err.message}`);
    return {};
  }
  return splitCommentaryByBoard(data.text);
}

function splitCommentaryByBoard(text) {
  // PDF extraction sometimes splits "Board" as "Boa rd".
  // Find all board heading start positions, then slice content between them.
  // Headings look like "Board 12." or "Board 12 [ AK5 Dealer W" (diagram starting on the same line).
  const headingRe = /(?:^|\n)[ \t]*[Bb]oa[ \t]*rd[ \t]+(\d+)(?:\.|(?=[ \t]*(?:[[\]{}♠♥♦♣]|Dealer|\n)))/g;
  const matches = [];
  let m;
  while ((m = headingRe.exec(text)) !== null) {
    // Board numbers only go up; anything else is a mention in the prose
    if (matches.length && parseInt(m[1]) <= matches[matches.length - 1].boardNum) continue;
    // headingStart: position of the \n before the heading (or 0), contentStart: after the matched heading
    const headingStart = m[0].startsWith('\n') ? m.index : m.index;
    matches.push({ boardNum: parseInt(m[1]), headingStart, contentStart: m.index + m[0].length });
  }
  const result = {};
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].contentStart;
    const end   = i + 1 < matches.length ? matches[i + 1].headingStart : text.length;
    const content = text.slice(start, end).trim();
    if (!isNaN(matches[i].boardNum) && content) result[matches[i].boardNum] = content;
  }
  return result;
}

// ─── Hands from commentary ────────────────────────────────────────────────────
// Commentary PDFs usually print each deal as a diagram: North's four suits,
// then West and East side by side, then South. The PDF font often maps the
// suit symbols to [ ] { } for spades, hearts, diamonds, clubs.

const SUIT_SYMBOLS = { '[': 'S', ']': 'H', '{': 'D', '}': 'C', '♠': 'S', '♥': 'H', '♦': 'D', '♣': 'C' };
const SUIT_SYMBOL_RE = /([[\]{}♠♥♦♣])/;
const DEALERS_BY_BOARD = ['N', 'E', 'S', 'W'];
const VUL_BY_BOARD = ['None', 'NS', 'EW', 'All', 'NS', 'EW', 'All', 'None',
  'EW', 'All', 'None', 'NS', 'All', 'None', 'NS', 'EW'];

// Split a suit line's text into its cards and any trailing text (e.g. "Q10964 Vul: None").
// Returns { cards: 'QT964', rest: 'Vul: None' }; a void is written as —, - or nothing.
function cardsOf(text) {
  const m = text.match(/^\s*((?:(?:10|[AKQJT2-9])(?![a-z])\s*)+|[—–-]\s*)/);
  if (!m) return { cards: '', rest: text.trim() }; // void printed as an empty suit
  const cards = m[1].replace(/10/g, 'T').replace(/[—–-]/g, '').replace(/\s+/g, '');
  return { cards, rest: text.slice(m[0].length).trim() };
}

// Returns { dealer, vulnerability, dealString } or null when no complete, valid deal is found.
function parseDealFromCommentary(text, boardNumber) {
  if (!text) return null;
  const lines = text.split('\n');

  // Collect the diagram: consecutive lines that start with a suit symbol
  const block = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (SUIT_SYMBOLS[t[0]]) { block.push(t); continue; }
    if (block.length) break;
  }
  const segments = [];
  const extras = []; // text beside the diagram, e.g. "Dealer N", "Vul: None"
  for (const rawLine of block) {
    // "Dealer N" / "Vul: N-S" beside the diagram may itself contain symbol characters
    const cut = rawLine.search(/\b(Dealer|Vul\b|Vulnerab)/i);
    const line = cut >= 0 ? rawLine.slice(0, cut) : rawLine;
    if (cut >= 0) extras.push(rawLine.slice(cut));
    const parts = line.split(SUIT_SYMBOL_RE);
    for (let i = 1; i < parts.length; i += 2) {
      const { cards, rest } = cardsOf(parts[i + 1] || '');
      segments.push({ suit: SUIT_SYMBOLS[parts[i]], cards });
      if (rest) extras.push(rest);
    }
  }
  if (segments.length !== 16 || segments.some(s => s.cards === null)) return null;

  // Reading order: N(S,H,D,C), then W/E pairs per suit, then S(S,H,D,C)
  const suits = ['S', 'H', 'D', 'C'];
  const layout = [
    ...suits.map(s => ['N', s]),
    ...suits.flatMap(s => [['W', s], ['E', s]]),
    ...suits.map(s => ['S', s])
  ];
  const hands = { N: {}, E: {}, S: {}, W: {} };
  for (let i = 0; i < 16; i++) {
    const [seat, suit] = layout[i];
    if (segments[i].suit !== suit) return null;
    hands[seat][suit] = segments[i].cards;
  }

  // No card twice
  const seen = new Set();
  const counts = {};
  for (const seat of ['N', 'E', 'S', 'W']) {
    counts[seat] = 0;
    for (const suit of suits) {
      for (const card of hands[seat][suit]) {
        if (seen.has(suit + card)) return null;
        seen.add(suit + card);
        counts[seat]++;
      }
    }
  }
  // A diagram printed with one card missing: when three hands are complete and exactly
  // one card is unaccounted for, it can only belong to the short hand.
  const short = ['N', 'E', 'S', 'W'].filter(seat => counts[seat] !== 13);
  if (short.length === 1 && counts[short[0]] === 12 && seen.size === 51) {
    const RANKS = 'AKQJT98765432';
    for (const suit of suits) {
      for (const rank of RANKS) {
        if (!seen.has(suit + rank)) {
          const cards = hands[short[0]][suit] + rank;
          hands[short[0]][suit] = [...cards].sort((a, b) => RANKS.indexOf(a) - RANKS.indexOf(b)).join('');
          counts[short[0]] = 13;
        }
      }
    }
  }
  // Every hand 13 cards
  if (Object.values(counts).some(n => n !== 13)) return null;

  // Heading like "N/S Vul. Dealer East." (PDF text may split words: "Dea ler Ea st")
  // ...or beside the diagram: "Dealer N", "Vul: None"
  const heading = [...lines.slice(0, 3), ...extras].join(' ').replace(/\s+/g, '');
  const dealerMatch = heading.match(/Dealer(North|East|South|West|[NESW])\b/i);
  const dealer = dealerMatch ? dealerMatch[1][0].toUpperCase() : DEALERS_BY_BOARD[(boardNumber - 1) % 4];
  let vulnerability = VUL_BY_BOARD[(boardNumber - 1) % 16];
  if (/(N\/S|N-S|NS)Vul|Vul[:.]?(N\/S|N-S|NS)/i.test(heading)) vulnerability = 'NS';
  else if (/(E\/W|E-W|EW)Vul|Vul[:.]?(E\/W|E-W|EW)/i.test(heading)) vulnerability = 'EW';
  else if (/(Both|All)Vul|Vul[:.]?(Both|All)|Gameall/i.test(heading)) vulnerability = 'All';
  else if (/(None|Neither)Vul|Vul[:.]?(None|Neither|Nil)|Loveall/i.test(heading)) vulnerability = 'None';

  const pbnHand = seat => suits.map(s => hands[seat][s]).join('.');
  return {
    dealer,
    vulnerability,
    dealString: `N:${pbnHand('N')} ${pbnHand('E')} ${pbnHand('S')} ${pbnHand('W')}`,
    hcp: Object.fromEntries(['N', 'E', 'S', 'W'].map(seat => [seat, handHcp(pbnHand(seat))]))
  };
}

// Board records (same shape as parsePbn) for commentary boards not already covered.
function boardsFromCommentary(commentaries, existingBoardNumbers = new Set()) {
  const boards = [];
  for (const [num, text] of Object.entries(commentaries || {})) {
    const boardNumber = parseInt(num);
    if (existingBoardNumbers.has(boardNumber)) continue;
    const deal = parseDealFromCommentary(text, boardNumber);
    if (!deal) continue;
    boards.push({
      boardNumber,
      dealer: deal.dealer,
      vulnerability: deal.vulnerability,
      dealString: deal.dealString,
      hcpNorth: deal.hcp.N,
      hcpEast: deal.hcp.E,
      hcpSouth: deal.hcp.S,
      hcpWest: deal.hcp.W,
      makeableContracts: null
    });
  }
  return boards;
}

// ─── URL metadata helpers ─────────────────────────────────────────────────────

function resolveHref(href, baseUrl) {
  if (!href) return null;
  try {
    return href.startsWith('http') ? href : new URL(href, baseUrl).href;
  } catch (_) { return null; }
}

// Extract a human-readable site name from a URL hostname (strips www. prefix).
function siteNameFromUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return null; }
}

// Extract a tournament/event ID from common URL query params or path segments.
function tournamentIdFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    for (const key of ['event', 'eventid', 'tournament', 'id', 'tid', 'simid', 'sim']) {
      const v = u.searchParams.get(key);
      if (v) return v;
    }
    // Fall back to last numeric path segment
    const seg = u.pathname.split('/').filter(Boolean).pop();
    if (seg && /^\d+$/.test(seg)) return seg;
  } catch (_) {}
  return null;
}

// Strip HTML tags and collapse whitespace from a fragment.
function stripHtml(s) { return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }

// ─── ecatsbridge / simpairs page scraper ─────────────────────────────────────
//
// The page lists one or more sessions. Each session block looks like:
//
//   <div class="subtableheaders">Charity Challenge Pairs - Monday</div>
//   ... Session 3237 ...
//   ... Date of Event: 09 March 2026 ...
//   <a href="https://www.simpairs.com/allfreq.asp?session=003237">Overall frequencies</a>
//   <a href="https://www.simpairs.com/files/003237 CHCH 2026 MON.PBN">...</a>
//   <a href="https://www.simpairs.com/files/003237 Monday ... Commentary.pdf">...</a>
//
// Strategy: split the HTML on session-header boundaries, then parse each chunk.

function scrapeResultsPage(html, baseUrl) {
  // ── Step 1: collect all links with position so we can assign them to sessions ──
  const linkRe = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const allLinks = [];
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const text = stripHtml(m[2]);
    const href = resolveHref(m[1].trim(), baseUrl);
    if (href) allLinks.push({ pos: m.index, href, text, lowerText: text.toLowerCase(), lowerHref: href.toLowerCase() });
  }

  // ── Step 2: find session block boundaries ────────────────────────────────────
  // Look for explicit session IDs in the text: "Session 3237" / "Session ID: 003237"
  // We use these positions to slice the HTML into per-session chunks.
  const sessionBlockRe = /Session\s+(\d{3,6})\b/gi;
  const sessionBlocks = [];
  while ((m = sessionBlockRe.exec(html)) !== null) {
    // Avoid duplicate hits for the same session number at very close positions
    const id = String(parseInt(m[1])); // normalise: strip leading zeros
    if (sessionBlocks.length === 0 || sessionBlocks[sessionBlocks.length - 1].sessionId !== id) {
      sessionBlocks.push({ sessionId: id, pos: m.index });
    }
  }

  // ── Step 3: for each block, extract name, date, and file links ───────────────
  function linksInRange(start, end) {
    return allLinks.filter(l => l.pos >= start && (end === undefined || l.pos < end));
  }

  function isCsvLink(l) {
    return l.lowerHref.includes('allfreq') ||
           l.lowerHref.includes('.csv')    ||
           l.lowerText.includes('overall freq') ||
           l.lowerText.includes('frequencies');
  }
  function isPbnLink(l) {
    return l.lowerHref.endsWith('.pbn') || l.lowerText.includes('pbn');
  }
  function isCommentaryLink(l) {
    return l.lowerHref.endsWith('.pdf') && l.lowerText.includes('comment');
  }

  // Find the session name from subtableheaders div just before this block
  function sessionNameBefore(pos) {
    const before = html.slice(0, pos);
    // Match the last subtableheaders div
    const re = /class=["']subtableheaders["'][^>]*>([\s\S]*?)<\/div>/gi;
    let last = null, mm;
    while ((mm = re.exec(before)) !== null) last = mm;
    if (last) return stripHtml(last[1]);
    // Fallback: last <h2> or <h3> before pos
    const hRe = /<h[2-4][^>]*>([\s\S]*?)<\/h[2-4]>/gi;
    last = null;
    while ((mm = hRe.exec(before)) !== null) last = mm;
    if (last) return stripHtml(last[1]);
    return null;
  }

  // Extract date from text around pos (within ~800 chars after block start)
  function dateInChunk(chunk) {
    const m = chunk.match(/Date\s+of\s+Event\s*:?\s*([\d]{1,2}\s+\w+\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}[-\/]\w{3,9}[-\/]\d{4})/i);
    if (m) return m[1].trim();
    // fallback: any date-like pattern
    const m2 = chunk.match(/(\d{1,2}\s+\w{3,9}\s+\d{4}|\d{4}-\d{2}-\d{2})/);
    return m2 ? m2[1].trim() : null;
  }

  const sessions = [];

  if (sessionBlocks.length > 0) {
    for (let i = 0; i < sessionBlocks.length; i++) {
      const blockStart = sessionBlocks[i].pos;
      const blockEnd   = i + 1 < sessionBlocks.length ? sessionBlocks[i + 1].pos : undefined;
      const chunk      = blockEnd !== undefined ? html.slice(blockStart, blockEnd) : html.slice(blockStart);
      const links      = linksInRange(blockStart, blockEnd);

      const csvLink        = links.find(isCsvLink)        || null;
      const pbnLink        = links.find(isPbnLink)        || null;
      const commentaryLink = links.find(isCommentaryLink) || null;

      if (!csvLink && !pbnLink) continue; // no downloadable data, skip

      sessions.push({
        sessionId:     sessionBlocks[i].sessionId,
        date:          dateInChunk(chunk),
        derivedName:   sessionNameBefore(blockStart),
        csvUrl:        csvLink?.href        || null,
        pbnUrl:        pbnLink?.href        || null,
        commentaryUrl: commentaryLink?.href || null,
      });
    }
  }

  // ── Step 4: fallback for pages without explicit "Session NNNN" markers ───────
  if (sessions.length === 0) {
    const csvLinks        = allLinks.filter(isCsvLink);
    const pbnLinks        = allLinks.filter(isPbnLink);
    const commentaryLinks = allLinks.filter(isCommentaryLink);
    const count           = Math.max(csvLinks.length, pbnLinks.length, 1);

    // Try to get a page-level name
    let fallbackName = null;
    const subRe = /class=["']subtableheaders["'][^>]*>([\s\S]*?)<\/div>/i;
    const subM  = html.match(subRe);
    if (subM) fallbackName = stripHtml(subM[1]);
    if (!fallbackName) {
      const hM = html.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i);
      if (hM) fallbackName = stripHtml(hM[1]);
    }

    for (let i = 0; i < count; i++) {
      sessions.push({
        sessionId:     null,
        date:          null,
        derivedName:   fallbackName,
        csvUrl:        csvLinks[i]?.href        || null,
        pbnUrl:        pbnLinks[i]?.href        || null,
        commentaryUrl: commentaryLinks[i]?.href || null,
      });
    }
  }

  return sessions;
}

// ─── Database save ────────────────────────────────────────────────────────────

function saveSimTournament({ name, sessionId, date, sourceUrl, siteName, externalTournamentId, boards, frequencies, commentaries }) {
  const db = getDb();

  const insertTournament   = db.prepare('INSERT INTO sim_tournaments (session_id, name, date, source_url, site_name, external_tournament_id, total_boards) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertBoard        = db.prepare('INSERT INTO sim_boards (sim_tournament_id, board_number, dealer, vulnerability, deal_string, hcp_north, hcp_south, hcp_east, hcp_west, makeable_contracts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertFreq         = db.prepare('INSERT INTO sim_frequencies (sim_tournament_id, board_number, score, frequency, fac_freq, ns_matchpoints, ew_matchpoints) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertCommentary   = db.prepare('INSERT OR REPLACE INTO sim_board_commentary (sim_tournament_id, board_number, commentary_text) VALUES (?, ?, ?)');

  const boardNums = new Set(boards.map(b => b.boardNumber));
  const freqNums  = new Set(frequencies.map(f => f.boardNumber));
  const allBoards = new Set([...boardNums, ...freqNums]);

  let simId;
  db.transaction(() => {
    const row = insertTournament.run(sessionId || null, name, date || null, sourceUrl || null, siteName || null, externalTournamentId || null, allBoards.size || null);
    simId = row.lastInsertRowid;

    for (const b of boards) {
      insertBoard.run(simId, b.boardNumber, b.dealer, b.vulnerability, b.dealString,
        b.hcpNorth, b.hcpSouth, b.hcpEast, b.hcpWest, b.makeableContracts || null);
    }
    for (const f of frequencies) {
      insertFreq.run(simId, f.boardNumber, f.score, f.frequency, f.facFreq, f.nsMatchpoints, f.ewMatchpoints);
    }
    for (const [boardNum, text] of Object.entries(commentaries)) {
      insertCommentary.run(simId, parseInt(boardNum), text);
    }
  })();

  return simId;
}

// ─── Main import functions ────────────────────────────────────────────────────

async function importFromBuffers({ name, sessionId, date, sourceUrl, siteName, externalTournamentId, csvBuffer, pbnBuffer, commentaryBuffer }) {
  let frequencies = [];
  let boards      = [];
  let commentaries = {};

  if (csvBuffer)        frequencies  = parseCsv(csvBuffer.toString('utf8'));
  if (pbnBuffer)        boards       = parsePbn(pbnBuffer.toString('utf8'));
  if (commentaryBuffer) commentaries = await extractCommentaryFromPdf(commentaryBuffer);

  // Boards without a PBN deal: try to read the hands from the commentary diagrams
  const commentaryBoards = boardsFromCommentary(commentaries, new Set(boards.map(b => b.boardNumber)));
  boards = [...boards, ...commentaryBoards];

  if (frequencies.length === 0 && boards.length === 0) {
    throw new Error('No data could be parsed — provide at least a CSV or PBN file.');
  }

  const resolvedName = name || (externalTournamentId ? `Tournament ${externalTournamentId}` : 'Imported Tournament');
  const simId = saveSimTournament({ name: resolvedName, sessionId, date, sourceUrl, siteName, externalTournamentId, boards, frequencies, commentaries });
  return {
    id:                       `sp_${simId}`,
    name:                     resolvedName,
    siteName:                 siteName || null,
    externalTournamentId:     externalTournamentId || null,
    boardsImported:           boards.length,
    frequencyRowsImported:    frequencies.length,
    boardsWithCommentary:     Object.keys(commentaries).length,
    handsFromCommentary:      commentaryBoards.length,
  };
}

// For an existing import: download a commentary PDF, store it per board, then read hands from it.
async function attachCommentaryFromUrl(simId, commentaryUrl) {
  const { buffer } = await fetchUrl(commentaryUrl);
  const commentaries = await extractCommentaryFromPdf(buffer);
  const boardNumbers = Object.keys(commentaries);
  if (boardNumbers.length === 0) throw new Error('No board commentary could be read from that PDF.');
  const db = getDb();
  const insert = db.prepare('INSERT OR REPLACE INTO sim_board_commentary (sim_tournament_id, board_number, commentary_text) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const [boardNum, text] of Object.entries(commentaries)) insert.run(simId, parseInt(boardNum), text);
  })();
  return { boardsWithCommentary: boardNumbers.length, ...backfillHandsFromCommentary(simId) };
}

// For an existing import: add hands read from its stored commentary to boards that have no deal yet.
function backfillHandsFromCommentary(simId) {
  const db = getDb();
  const commentaries = Object.fromEntries(db.prepare(
    'SELECT board_number, commentary_text FROM sim_board_commentary WHERE sim_tournament_id = ?'
  ).all(simId).map(r => [r.board_number, r.commentary_text]));
  const withDeal = new Set(db.prepare(
    "SELECT board_number FROM sim_boards WHERE sim_tournament_id = ? AND deal_string IS NOT NULL AND deal_string != ''"
  ).all(simId).map(r => r.board_number));

  const boards = boardsFromCommentary(commentaries, withDeal);
  const upsert = db.prepare(`
    INSERT INTO sim_boards (sim_tournament_id, board_number, dealer, vulnerability, deal_string, hcp_north, hcp_south, hcp_east, hcp_west, makeable_contracts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(sim_tournament_id, board_number) DO UPDATE SET
      dealer = excluded.dealer, vulnerability = excluded.vulnerability, deal_string = excluded.deal_string,
      hcp_north = excluded.hcp_north, hcp_south = excluded.hcp_south, hcp_east = excluded.hcp_east, hcp_west = excluded.hcp_west
  `);
  db.transaction(() => {
    for (const b of boards) {
      upsert.run(simId, b.boardNumber, b.dealer, b.vulnerability, b.dealString, b.hcpNorth, b.hcpSouth, b.hcpEast, b.hcpWest);
    }
  })();
  return {
    commentaryBoards: Object.keys(commentaries).length,
    alreadyHadHands: withDeal.size,
    handsAdded: boards.length,
    boardsAdded: boards.map(b => b.boardNumber)
  };
}

async function importFromUrls({ name, sessionId, date, pageUrl, csvUrl, pbnUrl, commentaryUrl, siteName, externalTournamentId }) {
  // If a results page URL is given without explicit file URLs, scrape the page
  let sessions = null;
  let pageDerivedName = null;
  if (pageUrl && !csvUrl && !pbnUrl) {
    const { buffer } = await fetchUrl(pageUrl);
    const html = buffer.toString('utf8');
    sessions = scrapeResultsPage(html, pageUrl);
    if (sessions.length === 0 || (!sessions[0].csvUrl && !sessions[0].pbnUrl)) {
      throw new Error('Could not find CSV or PBN download links on the results page.');
    }
    pageDerivedName = sessions[0].derivedName || null;
  }

  // Derive site name and tournament ID from URLs if not explicitly supplied
  const resolvedSiteName = siteName || siteNameFromUrl(pageUrl || csvUrl || pbnUrl);
  const resolvedExtId    = externalTournamentId || tournamentIdFromUrl(pageUrl || csvUrl || pbnUrl);

  // Build the list of sessions to import
  const toImport = sessions
    ? sessions.map((s) => {
        // Per-session name: explicit override > page-derived session name > fallback with session ID
        const resolvedName = name || s.derivedName || (s.sessionId ? `Session ${s.sessionId}` : (resolvedExtId ? `Tournament ${resolvedExtId}` : 'Imported Tournament'));
        return {
          name:                 resolvedName,
          sessionId:            s.sessionId || sessionId || null,
          date:                 s.date || date || null,
          sourceUrl:            pageUrl || s.csvUrl,
          siteName:             resolvedSiteName,
          externalTournamentId: resolvedExtId,
          csvUrl:               s.csvUrl,
          pbnUrl:               s.pbnUrl,
          commentaryUrl:        s.commentaryUrl,
        };
      })
    : [{
        name,
        sessionId,
        date,
        sourceUrl:            csvUrl || pbnUrl,
        siteName:             resolvedSiteName,
        externalTournamentId: resolvedExtId,
        csvUrl,
        pbnUrl,
        commentaryUrl,
      }];

  // Fetch a URL, returning null on any error (so one bad file doesn't abort the whole import).
  async function tryFetch(url) {
    if (!url) return null;
    try { return await fetchUrl(url); } catch (err) { console.error(`[simPairs] fetch failed: ${err.message}`); return null; }
  }

  const results = [];
  for (const session of toImport) {
    console.log(`[simPairs] importing session ${session.sessionId || '?'}: ${session.name}`);
    const [csvData, pbnData, commentaryData] = await Promise.all([
      tryFetch(session.csvUrl),
      tryFetch(session.pbnUrl),
      tryFetch(session.commentaryUrl),
    ]);

    const imported = await importFromBuffers({
      name:                 session.name,
      sessionId:            session.sessionId,
      date:                 session.date,
      sourceUrl:            session.sourceUrl,
      siteName:             session.siteName,
      externalTournamentId: session.externalTournamentId,
      csvBuffer:            csvData?.buffer        || null,
      pbnBuffer:            pbnData?.buffer        || null,
      commentaryBuffer:     commentaryData?.buffer || null,
    });
    console.log(`[simPairs] done session ${session.sessionId || '?'}: ${imported.frequencyRowsImported} freq rows, ${imported.boardsImported} boards, ${imported.boardsWithCommentary} commentary boards`);
    results.push(imported);
  }

  return results.length === 1 ? results[0] : results;
}

module.exports = { importFromUrls, importFromBuffers, parseCsv, parsePbn, parseDealFromCommentary, backfillHandsFromCommentary, attachCommentaryFromUrl };
