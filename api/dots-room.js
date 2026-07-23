/**
 * Vercel serverless — Dots invite rooms (Upstash Redis REST).
 * Env: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
 *
 * POST { action: 'create'|'join'|'move', ... }
 * GET  ?roomId=XXXXXX
 */

const TTL_SECONDS = 60 * 60 * 24; // 24h
const ROOM_PREFIX = 'vektor:dots:room:';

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

function redisUrl() {
  return process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
}

function redisToken() {
  return process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
}

function redisConfigured() {
  return !!(redisUrl() && redisToken());
}

async function redisCommand(args) {
  const url = redisUrl();
  const token = redisToken();
  if (!url || !token) {
    const err = new Error('Upstash Redis is not configured');
    err.code = 'NO_REDIS';
    throw err;
  }
  const res = await fetch(url.replace(/\/$/, ''), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });
  const data = await res.json();
  if (data.error) {
    const err = new Error(data.error);
    err.code = 'REDIS_ERROR';
    throw err;
  }
  return data.result;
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
    id += alphabet[(Math.random() * alphabet.length) | 0];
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

function sanitizeName(raw) {
  const name = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 32);
  return name || '';
}

function sanitizeChat(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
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
    inviteeName: room.inviteeName || '',
    hostName: room.hostName || '',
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

function parseBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body && typeof body === 'object' ? body : null;
}

function cors(res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!redisConfigured()) {
    return res.status(503).json({
      error: 'Online invite needs KV_REST_API_URL and KV_REST_API_TOKEN (Upstash) on the Vercel project'
    });
  }

  try {
    if (req.method === 'GET') {
      const roomId = String(req.query.roomId || '').trim().toUpperCase();
      if (!roomId) return res.status(400).json({ error: 'roomId required' });
      const room = await redisGet(ROOM_PREFIX + roomId);
      if (!room) return res.status(404).json({ error: 'Room not found or expired' });
      return res.status(200).json(publicRoom(room));
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = parseBody(req);
    if (!body) return res.status(400).json({ error: 'Invalid JSON body' });
    const action = body.action;

    if (action === 'create') {
      const size = GRID_SIZES[body.size] ? body.size : 'standard';
      const inviteeName = sanitizeName(body.inviteeName);
      const hostName = sanitizeName(body.hostName);
      if (!inviteeName) {
        return res.status(400).json({ error: 'inviteeName required' });
      }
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
      const roomId = String(body.roomId || '').trim().toUpperCase();
      if (!roomId) return res.status(400).json({ error: 'roomId required' });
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
      const roomId = String(body.roomId || '').trim().toUpperCase();
      const seat = body.seat === 2 ? 2 : body.seat === 1 ? 1 : null;
      const text = sanitizeChat(body.text);
      if (!roomId || !seat || !text) {
        return res.status(400).json({ error: 'roomId, seat, and text required' });
      }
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
      const roomId = String(body.roomId || '').trim().toUpperCase();
      const seat = body.seat === 2 ? 2 : body.seat === 1 ? 1 : null;
      const edge = body.edge;
      const expectedVersion = Number(body.expectedVersion);
      if (!roomId || !seat || !edge) {
        return res.status(400).json({ error: 'roomId, seat, and edge required' });
      }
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
