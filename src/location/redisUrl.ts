const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const normalizeRedisUrl = (value: string): string => {
  let normalized = value.trim();
  if (normalized.endsWith(';') && (normalized.slice(0, -1).endsWith("'") || normalized.slice(0, -1).endsWith('"'))) {
    normalized = normalized.slice(0, -1).trimEnd();
  }
  if (
    normalized.length >= 2 &&
    (normalized[0] === "'" || normalized[0] === '"') &&
    normalized[normalized.length - 1] === normalized[0]
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
};

/**
 * REDIS_TLS=false is the explicit opt-in for an UNENCRYPTED connection to a
 * remote Redis (for example a Redis Cloud free database without TLS). Without
 * it, remote redis:// is refused. TLS certificate checks are never disabled.
 */
export const plaintextRedisAllowed = (env: NodeJS.ProcessEnv = process.env) =>
  String(env.REDIS_TLS ?? '').trim().toLowerCase() === 'false';

let plaintextWarned = false;

export const validateRedisUrl = (value: string, env: NodeJS.ProcessEnv = process.env): string => {
  const normalized = normalizeRedisUrl(value);
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL');
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss://');
  }
  const remote = !LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (url.protocol === 'rediss:' && plaintextRedisAllowed(env)) {
    throw new Error('REDIS_TLS=false conflicts with a rediss:// URL: use redis:// or remove REDIS_TLS=false');
  }
  if (url.protocol === 'redis:' && remote) {
    if (!plaintextRedisAllowed(env)) {
      throw new Error('Remote Redis connections must use rediss:// (set REDIS_TLS=false to allow an unencrypted connection)');
    }
    if (!plaintextWarned) {
      plaintextWarned = true;
      console.warn(
        `[redis] WARNING: unencrypted connection to ${url.hostname} (REDIS_TLS=false). ` +
          'The password and all data travel in clear text. Use a TLS-enabled Redis in production.',
      );
    }
  }
  return normalized;
};

/**
 * The Redis URL from the environment:
 *  - REDIS_URL when set (takes precedence);
 *  - otherwise built from REDIS_HOST, REDIS_PORT (6379), REDIS_USERNAME
 *    (default), REDIS_PASSWORD, REDIS_DB (0) and REDIS_TLS (TLS unless "false").
 * Returns undefined when neither is configured (in-memory mode).
 */
export const resolveRedisUrl = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  if (env.REDIS_URL && env.REDIS_URL.trim()) return env.REDIS_URL;
  const host = normalizeRedisUrl(env.REDIS_HOST || '');
  if (!host) return undefined;
  const port = normalizeRedisUrl(env.REDIS_PORT || '') || '6379';
  if (!/^\d{1,5}$/.test(port)) throw new Error('REDIS_PORT must be a number');
  const user = normalizeRedisUrl(env.REDIS_USERNAME || '') || 'default';
  const password = normalizeRedisUrl(env.REDIS_PASSWORD || '');
  const db = normalizeRedisUrl(env.REDIS_DB || '') || '0';
  const scheme = plaintextRedisAllowed(env) ? 'redis' : 'rediss';
  const auth = password ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}@` : '';
  return `${scheme}://${auth}${host}:${port}/${db}`;
};

export const safeRedisError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return `${name}: ${message.replace(/\brediss?:\/\/[^\s"'<>]+/gi, 'redis://[REDACTED]')}`;
};
