// src/realtime/events.js
// WebSocket-based realtime event broadcaster.
// Clients subscribe per tournament. Director gets all events.
// SSE clients (player browser) are also tracked and receive the same events.

const { WebSocketServer } = require('ws');

// Map of tournamentId -> Set of WebSocket clients
const tournamentClients = new Map();
// Set of director WebSocket clients (receive all events)
const directorClients = new Set();
// Map of tournamentId -> Set of SSE response objects (player browsers)
const sseClients = new Map();

function setupWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/api/v1/events' });

  wss.on('connection', function handleConnection(ws, req) {
    // Client sends initial message: { type: "subscribe", tournamentId: "t_1", token: "..." }
    ws.on('message', function handleMessage(raw) {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'subscribe' && msg.tournamentId) {
          ws.tournamentId = msg.tournamentId;
          if (!tournamentClients.has(msg.tournamentId)) {
            tournamentClients.set(msg.tournamentId, new Set());
          }
          tournamentClients.get(msg.tournamentId).add(ws);
          ws.send(JSON.stringify({ type: 'subscribed', tournamentId: msg.tournamentId }));
        }
        if (msg.type === 'subscribe_director') {
          ws.isDirector = true;
          directorClients.add(ws);
          ws.send(JSON.stringify({ type: 'subscribed_director' }));
        }
      } catch (e) {
        // Ignore malformed messages
      }
    });

    ws.on('close', function handleClose() {
      if (ws.tournamentId) {
        const clients = tournamentClients.get(ws.tournamentId);
        if (clients) clients.delete(ws);
      }
      if (ws.isDirector) directorClients.delete(ws);
    });
  });

  return wss;
}

// Register an SSE response object for a tournament
function addSseClient(tournamentId, res) {
  if (!sseClients.has(tournamentId)) sseClients.set(tournamentId, new Set());
  sseClients.get(tournamentId).add(res);
}

// Unregister an SSE response object
function removeSseClient(tournamentId, res) {
  const clients = sseClients.get(tournamentId);
  if (clients) clients.delete(res);
}

// Broadcast an event to all subscribers of a tournament (WebSocket + SSE + director clients)
function broadcast(tournamentId, eventType, payload) {
  const event = JSON.stringify({
    type: eventType,
    timestamp: new Date().toISOString(),
    payload
  });

  // WebSocket clients
  const clients = tournamentClients.get(tournamentId);
  if (clients) {
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(event); // 1 = OPEN
    }
  }

  // Director WebSocket clients
  for (const ws of directorClients) {
    if (ws.readyState === 1) ws.send(event);
  }

  // SSE clients (player browsers)
  const ssec = sseClients.get(tournamentId);
  if (ssec) {
    for (const res of ssec) {
      try { res.write(`data: ${event}\n\n`); } catch (e) { /* client disconnected */ }
    }
  }
}

module.exports = { setupWebSocket, broadcast, addSseClient, removeSseClient };
