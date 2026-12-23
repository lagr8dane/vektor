/**
 * Shared request guards for the API functions: allowed origins, body size,
 * per-caller rate limits and daily budgets.
 *
 * The origin check is a speed bump, not authentication: a browser cannot fake
 * the Origin header from another site, but a script outside a browser can send
 * any header it likes. The rate limits and budgets are what bound the cost.
 */

const crypto = require('crypto');
const { redisConfigured, redisPipeline } = require('./redis');

const DEFAULT_ALLOWED_ORIGINS = ['https://atorgames.com', 'https://www.atorgames.com'];

function envInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function originOf(value) {
  if (!value || typeof value !== 'string' || value === 'null') return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** ALLOWED_ORIGINS: comma-separated origins. Unset or empty means the site's own two. */
function allowedOrigins() {
  const listed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => originOf(s.trim()))
    .filter(Boolean);
  return listed.length ? listed : DEFAULT_ALLOWED_ORIGINS;
}

function header(req, name) {
  const v = req.headers ? req.headers[name] : undefined;
  return Array.isArray(v) ? v[0] : v;
}

/**
 * True when the origin is on the allow-list, or is the very host that served
 * this request (so preview deployments and local runs call their own API).
 */
function originAllowed(origin, req) {
  if (!origin) return false;
  if (allowedOrigins().includes(origin)) return true;
  const host = String(header(req, 'host') || '').toLowerCase();
  try {
    return !!host && new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Checks Origin, then Referer. A request with neither passes only when the
 * browser marks it same-origin (plain same-origin GETs carry no Origin).
 * Returns { ok, origin }: origin is set when it may be echoed in CORS headers.
 */
function checkOrigin(req) {
  const rawOrigin = header(req, 'origin');
  if (rawOrigin) {
    const origin = originOf(rawOrigin);
    return originAllowed(origin, req) ? { ok: true, origin } : { ok: false, origin: null };
  }
  const rawReferer = header(req, 'referer');
  if (rawReferer) {
    const origin = originOf(rawReferer);
    return originAllowed(origin, req) ? { ok: true, origin } : { ok: false, origin: null };
  }
  if (header(req, 'sec-fetch-site') === 'same-origin') return { ok: true, origin: null };
  return { ok: false, origin: null };
}

/** Sets CORS headers for an allowed origin only. Never sends "*". */
function applyCors(res, origin, methods) {
  res.setHeader('Vary', 'Origin');
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

/**
 * A short one-way hash of the caller's IP, used as the rate-limit key so the
 * address itself is not written to the store. Vercel sets these headers.
 */
function callerKey(req) {
  const forwarded = String(header(req, 'x-forwarded-for') || '').split(',')[0].trim();
  const ip =
    String(header(req, 'x-real-ip') || '').trim() ||
    forwarded ||
    (req.socket && req.socket.remoteAddress) ||
    'unknown';
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0, 24);
}

/** Declared body size in bytes, or null when the header is missing. */
function declaredLength(req) {
  const n = Number(header(req, 'content-length'));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Reads the JSON body Vercel parsed. Returns { ok, body } or { ok: false, status, error }.
 * Rejects bodies over maxBytes, whether declared or measured.
 */
function readJsonBody(req, maxBytes) {
  const declared = declaredLength(req);
  if (declared != null && declared > maxBytes) {
    return { ok: false, status: 413, error: 'Request body too large' };
  }
  let body;
  try {
    body = req.body;
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
  if (typeof body === 'string') {
    if (Buffer.byteLength(body) > maxBytes) {
      return { ok: false, status: 413, error: 'Request body too large' };
    }
    try {
      body = JSON.parse(body);
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON body' };
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
    return { ok: false, status: 400, error: 'Expected JSON object' };
  }
  let measured;
  try {
    measured = Buffer.byteLength(JSON.stringify(body));
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
  if (measured > maxBytes) {
    return { ok: false, status: 413, error: 'Request body too large' };
  }
  return { ok: true, body };
}

// ── Counters ───────────────────────────────────────────────────────
// Fixed windows. In Redis the count is shared by every instance. In memory it
// lives in one warm function instance only, so it is a weaker, local limit.

const COUNTER_PREFIX = 'vektor:rl:';
const memoryCounters = new Map();
const MEMORY_MAX_KEYS = 5000;

function memoryHit(key, windowSec, now) {
  if (memoryCounters.size > MEMORY_MAX_KEYS) {
    for (const [k, v] of memoryCounters) {
      if (v.resetAt <= now) memoryCounters.delete(k);
    }
    if (memoryCounters.size > MEMORY_MAX_KEYS) memoryCounters.clear();
  }
  let entry = memoryCounters.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowSec * 1000 };
    memoryCounters.set(key, entry);
  }
  entry.count += 1;
  return entry.count;
}

/**
 * Counts one hit against a limit.
 *   name      what is limited, e.g. "phalanx:min"
 *   id        who (callerKey) or "all" for a global budget
 *   limit     hits allowed per window
 *   windowSec window length in seconds
 *   store     "auto" (Redis when configured, else memory), "redis" or "memory"
 * Returns { ok, count, limit, retryAfter, store }. Throws if Redis fails.
 */
async function hit(name, id, limit, windowSec, store) {
  const now = Date.now();
  const bucket = Math.floor(now / (windowSec * 1000));
  const retryAfter = Math.max(1, Math.ceil(((bucket + 1) * windowSec * 1000 - now) / 1000));
  const key = `${COUNTER_PREFIX}${name}:${id}:${bucket}`;
  const useRedis = store === 'redis' || (store !== 'memory' && redisConfigured());
  let count;
  if (useRedis) {
    const results = await redisPipeline([
      ['SET', key, '0', 'EX', String(windowSec + 10), 'NX'],
      ['INCR', key]
    ]);
    count = Number(results[1]);
    if (!Number.isFinite(count)) {
      const err = new Error('Unexpected counter value');
      err.code = 'REDIS_ERROR';
      throw err;
    }
  } else {
    count = memoryHit(key, windowSec, now);
  }
  return { ok: count <= limit, count, limit, retryAfter, store: useRedis ? 'redis' : 'memory' };
}

module.exports = {
  DEFAULT_ALLOWED_ORIGINS,
  envInt,
  allowedOrigins,
  checkOrigin,
  applyCors,
  callerKey,
  readJsonBody,
  hit
};
