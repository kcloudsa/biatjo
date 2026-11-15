const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export const validateRedisUrl = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL');
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss://');
  }
  if (url.protocol === 'redis:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error('Remote Redis connections must use rediss://');
  }
  return value;
};

export const safeRedisError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return `${name}: ${message.replace(/\brediss?:\/\/[^\s"'<>]+/gi, 'redis://[REDACTED]')}`;
};
