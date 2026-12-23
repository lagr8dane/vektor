/**
 * Vercel serverless — Dots invite rooms (Upstash Redis REST).
 * Env: KV_REST_API_URL + KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
 *
 * POST { action: 'create'|'join'|'move'|'chat', ... }
 * GET  ?roomId=XXXXXX
 *
 * Guards: requests must come from the site's own origins (a speed bump, not
 * authentication), bodies are small, and each action is rate limited. Seats
 * are still not authenticated: anyone who has the room code can act as either
 * player.
 *
 * Optional env (defaults in brackets):
 *   ALLOWED_ORIGINS          comma-separated origins [https://atorgames.com, https://www.atorgames.com]
 *   DOTS_MAX_BODY_BYTES      request body cap in bytes [2048]
 *   DOTS_CHAT_MAX_CHARS      chat message length, 200 at most [200]
 *   DOTS_CHAT_PER_10S        chat messages per seat per 10 seconds [5]
 *   DOTS_CHAT_PER_MIN        chat messages per caller per minute [40]
 *   DOTS_MOVES_PER_MIN       moves per caller per minute [240]
 *   DOTS_JOINS_PER_MIN       join attempts per caller per minute [20]
 *   DOTS_ROOMS_PER_HOUR      rooms created per caller per hour [30]
 *   DOTS_ROOMS_PER_DAY       rooms created per day, all callers [5000]
 *   DOTS_READS_PER_MIN       room reads per caller per minute, per instance [600]
 */

const crypto = require('crypto');
const { redisConfigured, redisCommand } = require('./_lib/redis');
const { envInt, checkOrigin, applyCors, callerKey, readJsonBody, hit } = require('./_lib/guard');

const TTL_SECONDS = 60 * 60 * 24; // 24h
const ROOM_PREFIX = 'vektor:dots:room:';
const ROOM_ID_PATTERN = /^[A-Z0-9]{6}$/;

function edgeId(kind, r, c) {
  return `${kind}:${r}:${c}`;
}

function parseEdgeId(id) {
  const m = /^(h|v):(\d+):(\d+)$/.exec(id);
  if (!m) return null;
  return { kind: m[1], r: Number(m[2]), c: Number(m[3]) };
}

function createGame(boxCols, boxRows) {
  const cols = Math.max(1, Math.min(12, Math.floor(boxCols) || 5));
  const rows = Math.max(1, Math.min(12, Math.floor(boxRows) || 5));
  return {
    boxCols: cols,
    boxRows: rows,
    edges: [],
    boxes: Array.from({ length: cols * rows }, () => 0),
    edgeOwners: [],
    currentPlayer: 1,
    scores: { 1: 0, 2: 0 },
    status: 'playing'
  };
}

const GRID_SIZES = {
  small: { boxCols: 3, boxRows: 3 },
  standard: { boxCols: 5, boxRows: 5 },
  large: { boxCols: 7, boxRows: 7 }
};

function allEdges(state) {
  const out = [];
  for (let r = 0; r <= state.boxRows; r++) {
    for (let c = 0; c < state.boxCols; c++) out.push(edgeId('h', r, c));
  }
  for (let r = 0; r < state.boxRows; r++) {
    for (let c = 0; c <= state.boxCols; c++) out.push(edgeId('v', r, c));
  }
  return out;
}

function edgesForBox(br, bc) {
  return [
    edgeId('h', br, bc),
    edgeId('h', br + 1, bc),
    edgeId('v', br, bc),
    edgeId('v', br, bc + 1)
  ];
}

function boxesTouchedByEdge(state, edge) {
  const p = parseEdgeId(edge);
  if (!p) return [];
  const out = [];
  if (p.kind === 'h') {
    if (p.r < state.boxRows) out.push({ br: p.r, bc: p.c });
    if (p.r > 0) out.push({ br: p.r - 1, bc: p.c });
  } else {
    if (p.c < state.boxCols) out.push({ br: p.r, bc: p.c });
    if (p.c > 0) out.push({ br: p.r, bc: p.c - 1 });
  }
  return out;
}

function applyMove(state, move) {
  if (!state || state.status === 'finished') {
    return { state, claimed: [], ok: false, reason: 'finished' };
  }
  if (!parseEdgeId(move)) {
    return { state, claimed: [], ok: false, reason: 'invalid_edge' };
  }
  if (state.edges.includes(move)) {
    return { state, claimed: [], ok: false, reason: 'taken' };
  }
  const valid = new Set(allEdges(state));
  if (!valid.has(move)) {
    return { state, claimed: [], ok: false, reason: 'oob' };
  }

  const player = state.currentPlayer;
  const edges = state.edges.concat([move]);
  const edgeOwners = (state.edgeOwners || []).concat([{ id: move, player }]);
  const placed = new Set(edges);
  const boxes = state.boxes.slice();
  const claimed = [];

  for (const { br, bc } of boxesTouchedByEdge(state, move)) {
    const idx = br * state.boxCols + bc;
    if (boxes[idx] !== 0) continue;
    if (edgesForBox(br, bc).every((e) => placed.has(e))) {
      boxes[idx] = player;
      claimed.push(idx);
    }
  }

  const scores = {
    1: state.scores[1] + (player === 1 ? claimed.length : 0),
    2: state.scores[2] + (player === 2 ? claimed.length : 0)
  };
  const finished = boxes.every((b) => b === 1 || b === 2);
  const nextPlayer = claimed.length > 0 ? player : player === 1 ? 2 : 1;

  return {
    ok: true,
    claimed,
    state: {
      boxCols: state.boxCols,
      boxRows: state.boxRows,
      edges,
      edgeOwners,
      boxes,
      scores,
      currentPlayer: finished ? player : nextPlayer,
      status: finished ? 'finished' : 'playing'
    }
  };
}

async function redisGet(key) {
  const raw = await redisCommand(['GET', key]);
  if (raw == null) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

async function redisSet(key, value, ttlSeconds) {
  const payload = JSON.stringify(value);
  // SET key value EX ttl
  await redisCommand(['SET', key, payload, 'EX', String(ttlSeconds)]);
}

function mintRoomId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < 6; i++) {
    id += alphabet[crypto.randomInt(alphabet.length)];
  }
  return id;
}

function normalizeState(raw, size) {
  if (raw && typeof raw === 'object' && Array.isArray(raw.edges) && Array.isArray(raw.boxes)) {
    return {
      boxCols: raw.boxCols,
      boxRows: raw.boxRows,
      edges: raw.edges,
      boxes: raw.boxes,
      edgeOwners: Array.isArray(raw.edgeOwners) ? raw.edgeOwners : [],
      currentPlayer: raw.currentPlayer === 2 ? 2 : 1,
      scores: {
        1: Number(raw.scores && raw.scores[1]) || 0,
        2: Number(raw.scores && raw.scores[2]) || 0
      },
      status: raw.status === 'finished' ? 'finished' : 'playing'
    };
  }
  const g = GRID_SIZES[size] || GRID_SIZES.standard;
  return createGame(g.boxCols, g.boxRows);
}

// Control characters, zero-width characters and text-direction overrides.
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

// Web addresses: with a scheme, starting www., or a bare domain. Bare domains are
// matched on endings that are not everyday words, or on any dotted name with a path,
// so "nice.it was close" stays and "example.com" or "a.it/x" goes.
const LINK_SCHEME = /\b[a-z][a-z0-9+.-]{1,15}:\/\/\S*/gi;
const LINK_WWW = /\bwww\.\S+/gi;
const LINK_PATH = /\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/\S*/gi;
const LINK_DOMAIN =
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|edu|gov|io|co|gg|tv|ly|app|dev|xyz|info|biz|link|site|online|top|club|live|shop|page|cc|gl|ru|uk|de|fr|nl|eu|ca|au|jp|cn|br)\b/gi;

function stripLinks(text) {
  return text
    .replace(LINK_SCHEME, '')
    .replace(LINK_WWW, '')
    .replace(LINK_PATH, '')
    .replace(LINK_DOMAIN, '');
}

/** Plain one-line text: hidden characters and links removed. */
function plainText(raw, max) {
  const text = String(raw == null ? '' : raw)
    .slice(0, 2000)
    .replace(HIDDEN_CHARS, ' ');
  return stripLinks(text).replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Names also lose angle brackets: pages cached from before the score chips
 * escaped names would otherwise run markup placed in a name.
 */
function sanitizeName(raw) {
  return typeof raw === 'string' ? plainText(raw.replace(/[<>]/g, ''), 32) : '';
}

/** Chat keeps characters like "<3"; the page escapes chat text when it draws it. */
function sanitizeChat(raw) {
  return typeof raw === 'string' ? plainText(raw, envInt('DOTS_CHAT_MAX_CHARS', 200, 1, 200)) : '';
}

function readRoomId(raw) {
  const roomId = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return ROOM_ID_PATTERN.test(roomId) ? roomId : '';
}

function publicRoom(room) {
  const finished = room.state && room.state.status === 'finished';
  return {
    roomId: room.roomId,
    size: room.size,
    state: room.state,
    seats: room.seats,
    version: room.version,
    status: room.state.status,
    // Cleaned again on the way out: rooms saved before names were cleaned may still be live.
    inviteeName: sanitizeName(room.inviteeName),
    hostName: sanitizeName(room.hostName),
    // Ephemeral match chat — omitted once the game ends
    chat: finished ? [] : Array.isArray(room.chat) ? room.chat.slice(-40) : []
  };
}

function pushSystem(room, text) {
  if (!Array.isArray(room.chat)) room.chat = [];
  room.chat.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    seat: 0,
    name: 'Game',
    text: String(text).slice(0, 200),
    ts: Date.now(),
    system: true
  });
  if (room.chat.length > 40) room.chat = room.chat.slice(-40);
}

/** Counts one hit; returns true when the caller is over the limit (and has been answered). */
async function limited(res, name, id, limit, windowSec, store) {
  const result = await hit(name, id, limit, windowSec, store);
  if (result.ok) return false;
  res.setHeader('Retry-After', String(result.retryAfter));
  res.status(429).json({ error: 'Too many requests. Wait a moment and try again.' });
  return true;
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  const origin = checkOrigin(req);
  applyCors(res, origin.origin, 'GET,POST,OPTIONS');
  if (!origin.ok) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!redisConfigured()) {
    return res.status(503).json({
      error: 'Online invite needs KV_REST_API_URL and KV_REST_API_TOKEN (Upstash) on the Vercel project'
    });
  }

  const who = callerKey(req);

  try {
    if (req.method === 'GET') {
      const rawRoomId = req.query ? req.query.roomId : '';
      if (!String(rawRoomId || '').trim()) return res.status(400).json({ error: 'roomId required' });
      const roomId = readRoomId(rawRoomId);
      if (!roomId) return res.status(404).json({ error: 'Room not found or expired' });
      // Reads are polled several times a second, so they are counted in memory, not in Redis.
      if (await limited(res, 'dots:read', who, envInt('DOTS_READS_PER_MIN', 600, 10, 100000), 60, 'memory')) return;
      const room = await redisGet(ROOM_PREFIX + roomId);
      if (!room) return res.status(404).json({ error: 'Room not found or expired' });
      return res.status(200).json(publicRoom(room));
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const read = readJsonBody(req, envInt('DOTS_MAX_BODY_BYTES', 2048, 256, 65536));
    if (!read.ok) return res.status(read.status).json({ error: read.error });
    const body = read.body;
    const action = body.action;

    if (action === 'create') {
      const size = GRID_SIZES[body.size] ? body.size : 'standard';
      const inviteeName = sanitizeName(body.inviteeName);
      const hostName = sanitizeName(body.hostName);
      if (!inviteeName) {
        return res.status(400).json({ error: 'inviteeName required' });
      }
      if (await limited(res, 'dots:create', who, envInt('DOTS_ROOMS_PER_HOUR', 30, 1, 100000), 3600)) return;
      if (await limited(res, 'dots:rooms', 'all', envInt('DOTS_ROOMS_PER_DAY', 5000, 1, 10000000), 86400)) return;
      // Always start fresh for create
      const fresh = createGame(
        (GRID_SIZES[size] || GRID_SIZES.standard).boxCols,
        (GRID_SIZES[size] || GRID_SIZES.standard).boxRows
      );
      let roomId = mintRoomId();
      for (let i = 0; i < 5; i++) {
        const existing = await redisGet(ROOM_PREFIX + roomId);
        if (!existing) break;
        roomId = mintRoomId();
      }
      const room = {
        roomId,
        size,
        state: fresh,
        seats: { 1: true, 2: false },
        version: 0,
        createdAt: Date.now(),
        inviteeName,
        hostName: hostName || 'Host',
        chat: []
      };
      pushSystem(room, `Waiting for ${inviteeName} to join…`);
      await redisSet(ROOM_PREFIX + roomId, room, TTL_SECONDS);
      return res.status(200).json({
        ...publicRoom(room),
        seat: 1
      });
    }

    if (action === 'join') {
      const roomId = readRoomId(body.roomId);
      if (!roomId) return res.status(400).json({ error: 'roomId required' });
      if (await limited(res, 'dots:join', who, envInt('DOTS_JOINS_PER_MIN', 20, 1, 100000), 60)) return;
      const room = await redisGet(ROOM_PREFIX + roomId);
      if (!room) return res.status(404).json({ error: 'Room not found or expired' });

      if (!room.seats[2]) {
        room.seats[2] = true;
        room.version = (room.version || 0) + 1;
        if (!Array.isArray(room.chat)) room.chat = [];
        const guest = room.inviteeName || 'Guest';
        pushSystem(room, `${guest} joined. Game on!`);
        await redisSet(ROOM_PREFIX + roomId, room, TTL_SECONDS);
        return res.status(200).json({ ...publicRoom(room), seat: 2 });
      }

      // Room full — allow rejoin as spectator? No: report conflict with seats snapshot
      return res.status(409).json({
        error: 'Room is full',
        ...publicRoom(room)
      });
    }

    if (action === 'chat') {
      const roomId = readRoomId(body.roomId);
      const seat = body.seat === 2 ? 2 : body.seat === 1 ? 1 : null;
      const text = sanitizeChat(body.text);
      if (!roomId || !seat || !text) {
        return res.status(400).json({ error: 'roomId, seat, and text required' });
      }
      if (await limited(res, 'dots:chat:ip', who, envInt('DOTS_CHAT_PER_MIN', 40, 1, 100000), 60)) return;
      if (await limited(res, 'dots:chat:seat', `${roomId}:${seat}`, envInt('DOTS_CHAT_PER_10S', 5, 1, 1000), 10)) return;
      const room = await redisGet(ROOM_PREFIX + roomId);
      if (!room) return res.status(404).json({ error: 'Room not found or expired' });
      if (!room.seats[seat]) {
        return res.status(403).json({ error: 'Seat not joined' });
      }
      if (!room.seats[1] || !room.seats[2]) {
        return res.status(409).json({ error: 'Wait for both players', ...publicRoom(room) });
      }
      if (room.state.status === 'finished') {
        return res.status(409).json({ error: 'Game over — chat closed', ...publicRoom(room) });
      }
      if (!Array.isArray(room.chat)) room.chat = [];
      const name =
        seat === 1
          ? room.hostName || 'Host'
          : room.inviteeName || 'Guest';
      room.chat.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        seat,
        name,
        text,
        ts: Date.now(),
        system: false
      });
      if (room.chat.length > 40) room.chat = room.chat.slice(-40);
      room.version = (room.version || 0) + 1;
      await redisSet(ROOM_PREFIX + roomId, room, TTL_SECONDS);
      return res.status(200).json(publicRoom(room));
    }

    if (action === 'move') {
      const roomId = readRoomId(body.roomId);
      const seat = body.seat === 2 ? 2 : body.seat === 1 ? 1 : null;
      const edge = typeof body.edge === 'string' ? body.edge.slice(0, 16) : '';
      const expectedVersion = Number(body.expectedVersion);
      if (!roomId || !seat || !edge) {
        return res.status(400).json({ error: 'roomId, seat, and edge required' });
      }
      if (await limited(res, 'dots:move', who, envInt('DOTS_MOVES_PER_MIN', 240, 1, 100000), 60)) return;
      const room = await redisGet(ROOM_PREFIX + roomId);
      if (!room) return res.status(404).json({ error: 'Room not found or expired' });
      if (!room.seats[seat]) {
        return res.status(403).json({ error: 'Seat not joined' });
      }
      if (room.state.currentPlayer !== seat) {
        return res.status(409).json({ error: 'Not your turn', ...publicRoom(room) });
      }
      if (Number.isFinite(expectedVersion) && expectedVersion !== room.version) {
        return res.status(409).json({ error: 'Stale version', ...publicRoom(room) });
      }

      const result = applyMove(room.state, edge);
      if (!result.ok) {
        return res.status(400).json({ error: result.reason || 'Illegal move', ...publicRoom(room) });
      }
      room.state = result.state;
      room.version = (room.version || 0) + 1;
      if (result.state.status === 'finished') {
        const s1 = result.state.scores[1];
        const s2 = result.state.scores[2];
        let endMsg = 'Draw!';
        if (s1 > s2) endMsg = `${room.hostName || 'Host'} wins ${s1}–${s2}`;
        else if (s2 > s1) endMsg = `${room.inviteeName || 'Guest'} wins ${s2}–${s1}`;
        pushSystem(room, endMsg + ' · chat closed');
        // Drop user chat after finish; keep final system line only
        room.chat = room.chat.filter((m) => m.system).slice(-3);
      }
      await redisSet(ROOM_PREFIX + roomId, room, TTL_SECONDS);
      return res.status(200).json({
        ...publicRoom(room),
        claimed: result.claimed,
        seat
      });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('dots-room', err);
    if (err && err.code === 'NO_REDIS') {
      return res.status(503).json({
        error: 'Online invite needs KV_REST_API_URL and KV_REST_API_TOKEN (Upstash) on the Vercel project'
      });
    }
    return res.status(500).json({ error: 'Server error' });
  }
};

// Exposed for tests only; Vercel calls the default export.
module.exports.sanitizeChat = sanitizeChat;
module.exports.sanitizeName = sanitizeName;
