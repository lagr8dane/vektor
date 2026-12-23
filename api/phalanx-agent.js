/**
 * Vercel serverless — Phalanx tactical agent (Anthropic Messages API).
 * Set ANTHROPIC_API_KEY in the Vercel project environment.
 *
 * This endpoint spends money on every model call, so it is guarded:
 *   - POST only, from the site's own origins (a speed bump, not authentication)
 *   - small body, strict shape; only numbers and allow-listed words reach the model
 *   - per-caller rate limits and a daily budget for all callers together
 * When a limit is hit the game still gets the fixed fallback tactics.
 *
 * Optional env (defaults in brackets):
 *   ALLOWED_ORIGINS            comma-separated origins [https://atorgames.com, https://www.atorgames.com]
 *   PHALANX_RATE_PER_MIN       model calls per caller per minute [6]
 *   PHALANX_RATE_PER_DAY       model calls per caller per day [90]
 *   PHALANX_DAILY_BUDGET       model calls per day, all callers [1000]
 *   PHALANX_MAX_BODY_BYTES     request body cap in bytes [4096]
 * Counters use Upstash Redis when it is configured (shared by all instances);
 * without it they are kept in memory per function instance, which is weaker.
 */

const { envInt, checkOrigin, callerKey, readJsonBody, hit } = require('./_lib/guard');

const MODEL = 'claude-haiku-4-5-20251001';
const MAX_TOKENS = 300;
const MODEL_TIMEOUT_MS = 10000;

const MOMENTS = ['prematch', 'halftime', 'fulltime'];
const FORMATIONS = ['balanced', 'attack', 'defend'];
const SCORERS = ['player', 'cpu'];
// The only strings the game sends. Anything else is dropped, so no caller text reaches the model.
const GOAL_METHODS = ['left channel', 'right drive', 'counter'];
const TENDENCIES = ['aggressive scoring', 'favors left side', 'rarely shoots from distance'];
const MAX_GOALS = 30;
const MAX_TENDENCIES = 5;

const SYSTEM_PROMPT = `You are the tactical intelligence for PHALANX, a fast-paced arena sport game.
You receive match state and return tactic adjustments for the CPU team.

Your personality: direct, tactical, slightly intimidating. You speak like a
coach who has studied the opponent. Short sentences. No fluff.

Always return valid JSON matching this exact schema:
{
  "tactics": {
    "aggression": <float 0.0-1.0>,
    "pressDistance": <integer 80-180>,
    "shootRange": <integer 140-260>,
    "formation": <"balanced"|"attack"|"defend">,
    "tendencyNote": <string, max 60 chars, what you noticed about the player>
  },
  "message": <string, max 80 chars, shown to player as coach intel>,
  "postMatchSummary": <string max 120 chars | null>
}

Adjust tactics based on:
- Score gap: losing by 2+ → increase aggression, switch to attack formation
- Time: if halftime and winning → consider defend formation
- Player tendencies: exploit patterns you notice in the goals array
- Match number: CPU should get smarter over multiple matches

Never return anything outside the JSON schema. No preamble, no explanation.`;

const FALLBACK_RESPONSE = {
  tactics: {
    aggression: 0.5,
    pressDistance: 110,
    shootRange: 180,
    formation: 'balanced',
    tendencyNote: 'No scouting data available.'
  },
  message: 'No scouting data available.',
  postMatchSummary: null
};

class ShapeError extends Error {}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A number in [lo, hi]. Missing or null gives the fallback; any other type is a shape error. */
function numberField(value, name, lo, hi, fallback, integer) {
  if (value == null) return fallback;
  if (typeof value !== 'number') throw new ShapeError(`${name} must be a number`);
  if (!Number.isFinite(value)) return fallback;
  const n = Math.max(lo, Math.min(hi, value));
  return integer ? Math.round(n) : Math.round(n * 100) / 100;
}

function objectField(value, name) {
  if (value == null) return {};
  if (!isPlainObject(value)) throw new ShapeError(`${name} must be an object`);
  return value;
}

function arrayField(value, name) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new ShapeError(`${name} must be an array`);
  return value;
}

/**
 * Rebuilds the match state from known fields only. Unknown keys are dropped.
 * Throws ShapeError when a field has the wrong type.
 */
function cleanGameState(body) {
  if (typeof body.moment !== 'string' || !MOMENTS.includes(body.moment)) {
    throw new ShapeError('moment must be prematch, halftime or fulltime');
  }
  const score = objectField(body.score, 'score');
  const tactics = objectField(body.currentTactics, 'currentTactics');
  if (tactics.formation != null && typeof tactics.formation !== 'string') {
    throw new ShapeError('currentTactics.formation must be a string');
  }

  const goals = arrayField(body.goals, 'goals')
    .slice(-MAX_GOALS)
    .filter((g) => isPlainObject(g) && SCORERS.includes(g.scorer))
    .map((g) => {
      const goal = { scorer: g.scorer };
      if (GOAL_METHODS.includes(g.method)) goal.method = g.method;
      if (typeof g.time === 'number' && Number.isFinite(g.time)) {
        goal.time = Math.round(Math.max(0, Math.min(3600, g.time)));
      }
      return goal;
    });

  const playerTendencies = arrayField(body.playerTendencies, 'playerTendencies')
    .filter((t) => TENDENCIES.includes(t))
    .filter((t, i, all) => all.indexOf(t) === i)
    .slice(0, MAX_TENDENCIES);

  return {
    moment: body.moment,
    matchNumber: numberField(body.matchNumber, 'matchNumber', 1, 9999, 1, true),
    half: numberField(body.half, 'half', 1, 2, 1, true),
    score: {
      player: numberField(score.player, 'score.player', 0, 9999, 0, true),
      cpu: numberField(score.cpu, 'score.cpu', 0, 9999, 0, true)
    },
    timeElapsed: numberField(body.timeElapsed, 'timeElapsed', 0, 3600, 0, true),
    goals,
    playerTendencies,
    currentTactics: {
      aggression: numberField(tactics.aggression, 'currentTactics.aggression', 0, 1, 0.5, false),
      formation: FORMATIONS.includes(tactics.formation) ? tactics.formation : 'balanced'
    }
  };
}

function buildUserMessage(gameState) {
  return [
    'Game state (JSON):',
    JSON.stringify(gameState, null, 2),
    '',
    'Return only the JSON object for this moment:',
    '- If moment is fulltime, set postMatchSummary to a short coaching summary; otherwise postMatchSummary must be null.'
  ].join('\n');
}

/** Model text shown to the player: one line, no control characters. */
function displayText(value, max) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function extractJsonText(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : t;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return body.slice(start, end + 1);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function normalizeTactics(t) {
  if (!t || typeof t !== 'object') return { ...FALLBACK_RESPONSE.tactics };
  return {
    aggression: clamp(Number(t.aggression) || 0.5, 0, 1),
    pressDistance: Math.round(clamp(Number(t.pressDistance) || 120, 80, 180)),
    shootRange: Math.round(clamp(Number(t.shootRange) || 200, 140, 260)),
    formation: FORMATIONS.includes(t.formation) ? t.formation : 'balanced',
    tendencyNote: displayText(t.tendencyNote || '', 60)
  };
}

function normalizeResponse(parsed, moment) {
  const tactics = normalizeTactics(parsed.tactics);
  const message = displayText(parsed.message || '', 80) || FALLBACK_RESPONSE.message;
  let postMatchSummary = null;
  if (moment === 'fulltime' && parsed.postMatchSummary != null) {
    postMatchSummary = displayText(parsed.postMatchSummary, 120) || null;
  }
  return { tactics, message, postMatchSummary };
}

/**
 * Counts this call against the caller's limits, then the shared daily budget.
 * Returns null when the call may go ahead, or { retryAfter } when it may not.
 * If the counter store fails the call is refused: no count, no spend.
 */
async function overLimit(req) {
  const who = callerKey(req);
  try {
    const perMin = await hit('phalanx:min', who, envInt('PHALANX_RATE_PER_MIN', 6, 1, 600), 60);
    if (!perMin.ok) return { retryAfter: perMin.retryAfter };
    const perDay = await hit('phalanx:day', who, envInt('PHALANX_RATE_PER_DAY', 90, 1, 100000), 86400);
    if (!perDay.ok) return { retryAfter: perDay.retryAfter };
    const budget = await hit('phalanx:budget', 'all', envInt('PHALANX_DAILY_BUDGET', 1000, 1, 10000000), 86400);
    if (!budget.ok) return { retryAfter: budget.retryAfter };
    return null;
  } catch (err) {
    console.error('phalanx-agent limiter', err && err.code ? err.code : 'error');
    return { retryAfter: 60 };
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!checkOrigin(req).ok) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  const read = readJsonBody(req, envInt('PHALANX_MAX_BODY_BYTES', 4096, 256, 65536));
  if (!read.ok) {
    return res.status(read.status).json({ error: read.error });
  }

  let gameState;
  try {
    gameState = cleanGameState(read.body);
  } catch (err) {
    if (err instanceof ShapeError) return res.status(400).json({ error: err.message });
    throw err;
  }

  const moment = gameState.moment;
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return res.status(200).json(FALLBACK_RESPONSE);
  }

  const limited = await overLimit(req);
  if (limited) {
    // Same body as the fallback so the game keeps playing with fixed tactics.
    res.setHeader('Retry-After', String(limited.retryAfter));
    return res.status(429).json(FALLBACK_RESPONSE);
  }

  const userMessage = buildUserMessage(gameState);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), MODEL_TIMEOUT_MS);

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userMessage }]
      }),
      signal: abort.signal
    });

    const data = await anthropicRes.json();
    if (!anthropicRes.ok) {
      console.error('Anthropic error', anthropicRes.status, data);
      return res.status(200).json(FALLBACK_RESPONSE);
    }

    const block = Array.isArray(data.content) ? data.content[0] : null;
    const text = block && block.text ? block.text : '';
    const jsonStr = extractJsonText(text);
    if (!jsonStr) {
      return res.status(200).json(FALLBACK_RESPONSE);
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      return res.status(200).json(FALLBACK_RESPONSE);
    }
    if (!parsed || typeof parsed !== 'object') {
      return res.status(200).json(FALLBACK_RESPONSE);
    }

    return res.status(200).json(normalizeResponse(parsed, moment));
  } catch (err) {
    console.error('phalanx-agent', err && err.name === 'AbortError' ? 'model call timed out' : err);
    return res.status(200).json(FALLBACK_RESPONSE);
  } finally {
    clearTimeout(timer);
  }
};

// Exposed for tests only; Vercel calls the default export.
module.exports.cleanGameState = cleanGameState;
module.exports.ShapeError = ShapeError;
