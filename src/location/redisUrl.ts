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

export const validateRedisUrl = (value: string): string => {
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
  if (
    url.protocol === 'redis:' &&
    !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error('Remote Redis connections must use rediss://');
  }
  return normalized;
};

export const safeRedisError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return `${name}: ${message.replace(/\brediss?:\/\/[^\s"'<>]+/gi, 'redis://[REDACTED]')}`;
};
