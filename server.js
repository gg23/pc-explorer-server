/**
 * PC Explorer — Multiplayer Server
 * Handles player connections, position sync, scores, and leaderboard.
 * Deploy to Railway.app (free tier).
 */

const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;

// ── Player colours (assigned in order) ─────────────────────────
const COLOURS = [
  '#ff6b6b','#4ecdc4','#ffd93d','#a29bfe','#fd79a8',
  '#00b894','#e17055','#74b9ff','#55efc4','#fdcb6e',
  '#e84393','#00cec9','#6c5ce7','#fab1a0','#81ecec',
];

// ── State ───────────────────────────────────────────────────────
const players = new Map(); // ws → player object
let colourIndex = 0;
let gamePhase = 'lobby'; // 'lobby' | 'playing' | 'finished'
let gameStartTime = null;
let countdownTimer = null;

function makeId() {
  return Math.random().toString(36).substr(2, 6).toUpperCase();
}

function broadcast(data, excludeWs = null) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === 1 && client !== excludeWs) {
      client.send(msg);
    }
  });
}

function broadcastAll(data) {
  broadcast(data, null);
}

function sendTo(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

function getLeaderboard() {
  return [...players.values()]
    .sort((a, b) => b.score - a.score || a.finishTime - b.finishTime)
    .map(p => ({
      id: p.id,
      name: p.name,
      colour: p.colour,
      score: p.score,
      room: p.room,
      finished: p.finished,
      finishTime: p.finished ? Math.round((p.finishTime - gameStartTime) / 1000) : null,
    }));
}

function getPlayerList() {
  return [...players.values()].map(p => ({
    id: p.id,
    name: p.name,
    colour: p.colour,
    score: p.score,
    room: p.room,
    x: p.x,
    z: p.z,
    yaw: p.yaw,
    finished: p.finished,
  }));
}

// ── Connection handler ──────────────────────────────────────────
wss.on('connection', (ws) => {
  const playerId = makeId();
  const colour = COLOURS[colourIndex % COLOURS.length];
  colourIndex++;

  const player = {
    id: playerId,
    name: 'Player',
    colour,
    score: 0,
    room: 0,
    x: 0,
    z: 13,
    yaw: Math.PI,
    finished: false,
    finishTime: null,
    identified: [], // array of "room:compId" strings
    ws,
  };
  players.set(ws, player);

  console.log(`[+] ${playerId} connected. Total: ${players.size}`);

  // Send the new player their ID, colour, current players, and game phase
  sendTo(ws, {
    type: 'welcome',
    id: playerId,
    colour,
    phase: gamePhase,
    players: getPlayerList().filter(p => p.id !== playerId),
    leaderboard: getLeaderboard(),
  });

  // Tell everyone else a new player joined
  broadcast({ type: 'player_joined', player: { id: playerId, name: player.name, colour, score: 0, room: 0, x: 0, z: 13, yaw: Math.PI, finished: false } }, ws);

  // ── Message handler ───────────────────────────────────────────
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const p = players.get(ws);
    if (!p) return;

    switch (msg.type) {

      case 'set_name':
        p.name = String(msg.name).trim().slice(0, 20) || 'Player';
        broadcastAll({ type: 'player_update', id: p.id, name: p.name });
        break;

      case 'move':
        p.x = msg.x; p.z = msg.z; p.yaw = msg.yaw; p.room = msg.room;
        // Broadcast position to others (not sender)
        broadcast({ type: 'move', id: p.id, x: p.x, z: p.z, yaw: p.yaw, room: p.room }, ws);
        break;

      case 'identified':
        // A player correctly identified a component
        const key = msg.room + ':' + msg.compId;
        if (!p.identified.includes(key)) {
          p.identified.push(key);
          p.score += msg.pts || 10;
          broadcastAll({
            type: 'score_update',
            id: p.id,
            score: p.score,
            compId: msg.compId,
            room: msg.room,
            leaderboard: getLeaderboard(),
          });
        }
        break;

      case 'wrong_answer':
        // Player got a wrong answer — reset their progress
        p.score = 0;
        p.room = 0;
        p.identified = [];
        p.x = 0; p.z = 13; p.yaw = Math.PI;
        broadcastAll({
          type: 'player_reset',
          id: p.id,
          leaderboard: getLeaderboard(),
        });
        break;

      case 'room_change':
        p.room = msg.room;
        broadcastAll({ type: 'room_change', id: p.id, room: p.room, leaderboard: getLeaderboard() });
        break;

      case 'finished':
        if (!p.finished) {
          p.finished = true;
          p.finishTime = Date.now();
          if (!gameStartTime) gameStartTime = p.finishTime;
          broadcastAll({
            type: 'player_finished',
            id: p.id,
            name: p.name,
            score: p.score,
            leaderboard: getLeaderboard(),
          });
          // Check if all players finished
          const allDone = [...players.values()].every(pl => pl.finished);
          if (allDone) {
            gamePhase = 'finished';
            broadcastAll({ type: 'game_over', leaderboard: getLeaderboard() });
          }
        }
        break;

      case 'start_game':
        // Any player can start — begins 5s countdown
        if (gamePhase === 'lobby') {
          gamePhase = 'countdown';
          let count = 5;
          broadcastAll({ type: 'countdown', count });
          countdownTimer = setInterval(() => {
            count--;
            if (count > 0) {
              broadcastAll({ type: 'countdown', count });
            } else {
              clearInterval(countdownTimer);
              gamePhase = 'playing';
              gameStartTime = Date.now();
              broadcastAll({ type: 'game_start' });
            }
          }, 1000);
        }
        break;

      case 'reset_lobby':
        // Teacher reset
        gamePhase = 'lobby';
        gameStartTime = null;
        if (countdownTimer) clearInterval(countdownTimer);
        players.forEach(pl => {
          pl.score = 0; pl.room = 0; pl.finished = false;
          pl.finishTime = null; pl.identified = [];
          pl.x = 0; pl.z = 13; pl.yaw = Math.PI;
        });
        broadcastAll({ type: 'lobby_reset', leaderboard: getLeaderboard() });
        break;

      case 'chat':
        broadcastAll({ type: 'chat', id: p.id, name: p.name, colour: p.colour, text: String(msg.text).slice(0, 120) });
        break;
    }
  });

  // ── Disconnect ────────────────────────────────────────────────
  ws.on('close', () => {
    const p = players.get(ws);
    if (p) {
      console.log(`[-] ${p.id} (${p.name}) disconnected. Total: ${players.size - 1}`);
      players.delete(ws);
      broadcastAll({ type: 'player_left', id: p.id, leaderboard: getLeaderboard() });
    }
  });

  ws.on('error', (err) => console.error('WS error:', err.message));
});

// ── Health check endpoint ───────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    players: players.size,
    phase: gamePhase,
    uptime: Math.round(process.uptime()) + 's',
  });
});

app.get('/status', (req, res) => {
  res.json({
    players: getPlayerList().map(p => ({ id: p.id, name: p.name, score: p.score, room: p.room, finished: p.finished })),
    phase: gamePhase,
    leaderboard: getLeaderboard(),
  });
});

server.listen(PORT, () => {
  console.log(`PC Explorer server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/`);
});
