// server.js
// Entry point for the Bridge Tournament Server.
// Starts HTTP server, initialises database, mounts all API routes, and sets up WebSocket.

const http = require('http');
const express = require('express');
const path = require('path');
const { openDatabase, getDb } = require('./src/db/database');
const { setupWebSocket, addSseClient, removeSseClient } = require('./src/realtime/events');
const responseMiddleware = require('./src/middleware/response');

// Route modules
const tournamentsRouter = require('./src/routes/tournaments');
const playersRouter = require('./src/routes/players');
const entriesRouter = require('./src/routes/entries');
const accessRouter = require('./src/routes/access');
const movementRouter = require('./src/routes/movement');
const roundsRouter = require('./src/routes/rounds');
const boardResultsRouter = require('./src/routes/boardResults');
const standingsRouter = require('./src/routes/standings');
const directorRouter = require('./src/routes/director');
const playerContextRouter = require('./src/routes/playerContext');
const simPairsRouter      = require('./src/routes/simPairs');
const robberRouter        = require('./src/routes/robber');

const PORT = process.env.PORT || 3000;

function createApp() {
  const app = express();

  app.use(express.json());
  app.use(responseMiddleware);

  // Serve static files for player and director UIs
  app.use('/player',   express.static(path.join(__dirname, 'public/player')));
  app.use('/director', express.static(path.join(__dirname, 'public/director')));
  app.use('/robber',   express.static(path.join(__dirname, 'public/robber')));
  app.use(express.static(path.join(__dirname, 'public')));

  // API routes
  const api = '/api/v1';
  app.use(`${api}/tournaments`, tournamentsRouter);
  app.use(`${api}/players`, playersRouter);
  app.use(`${api}/tournaments`, entriesRouter);
  app.use(`${api}/tournaments`, accessRouter);
  app.use(`${api}/tournaments`, movementRouter);
  app.use(`${api}/tournaments`, roundsRouter);
  app.use(`${api}/tournaments`, boardResultsRouter);
  app.use(`${api}/tournaments`, standingsRouter);
  app.use(`${api}/tournaments`, directorRouter);
  app.use(`${api}/tournaments`, playerContextRouter);
  app.use(`${api}/sim-pairs`,  simPairsRouter);
  app.use(`${api}/robber`,     robberRouter);

  // SSE endpoint for player subscriptions
  app.get(`${api}/tournaments/:tournamentId/events/stream`, function handleSSE(req, res) {
    const tid = req.params.tournamentId;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    addSseClient(tid, res);
    const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => {
      clearInterval(keepAlive);
      removeSseClient(tid, res);
    });
  });

  // Health check
  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // 404 for unknown API routes
  app.use(`${api}/*`, (req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'Endpoint not found.' }, meta: { requestId: 'n/a' } });
  });

  return app;
}

function createDirectorToken() {
  const db = getDb();
  const existing = db.prepare('SELECT token FROM director_tokens LIMIT 1').get();
  if (existing) return existing.token;

  const token = `dir_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO director_tokens (token, label) VALUES (?, ?)').run(token, 'default');
  return token;
}

function start() {
  openDatabase();

  const app = createApp();
  const server = http.createServer(app);
  setupWebSocket(server);

  server.listen(PORT, '0.0.0.0', function onListen() {
    const directorToken = createDirectorToken();
    console.log('');
    console.log('========================================');
    console.log('  Bridge Tournament Server');
    console.log(`  http://localhost:${PORT}`);
    console.log('');
    console.log('  Player UI:   http://localhost:' + PORT + '/player');
    console.log('  Director UI: http://localhost:' + PORT + '/director');
    console.log('');
    console.log('  Director token (keep secret):');
    console.log('  ' + directorToken);
    console.log('========================================');
    console.log('');
  });
}

start();
