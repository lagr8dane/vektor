/**
 * Upstash Redis over REST (Vercel Marketplace). Shared by the API functions.
 * Env: KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN.
 * Files under api/_lib are not served as routes.
 */

function redisUrl() {
  return process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
}

function redisToken() {
  return process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
}

function redisConfigured() {
  return !!(redisUrl() && redisToken());
}

async function redisPost(path, payload) {
  const url = redisUrl();
  const token = redisToken();
  if (!url || !token) {
    const err = new Error('Upstash Redis is not configured');
    err.code = 'NO_REDIS';
    throw err;
  }
  const res = await fetch(url.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  return res.json();
}

function redisError(message) {
  const err = new Error(message);
  err.code = 'REDIS_ERROR';
  return err;
}

async function redisCommand(args) {
  const data = await redisPost('', args);
  if (!data || data.error) throw redisError((data && data.error) || 'Redis error');
  return data.result;
}

/** Runs several commands in one round trip. Returns the results in order. */
async function redisPipeline(commands) {
  const data = await redisPost('/pipeline', commands);
  if (!Array.isArray(data)) throw redisError((data && data.error) || 'Redis pipeline error');
  return data.map((entry) => {
    if (!entry || entry.error) throw redisError((entry && entry.error) || 'Redis pipeline error');
    return entry.result;
  });
}

module.exports = { redisUrl, redisToken, redisConfigured, redisCommand, redisPipeline };
