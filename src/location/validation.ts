import type { LocationConfig } from './config';

/** Raw payload of driver:location / trip:location / driver:online. */
export interface RawLocationPayload {
  driverId?: unknown;
  tripId?: unknown;
  lat?: unknown;
  lng?: unknown;
  /** Optional device timestamp of the fix (epoch ms or seconds). */
  ts?: unknown;
  /** Optional per-session sequence number. */
  seq?: unknown;
}

export interface ValidLocation {
  driverId: string;
  lat: number;
  lng: number;
  /** Ordering timestamp (epoch ms): device time clamped to server time + skew, or server time. */
  ts: number;
  seq: number | null;
}

export type ValidationError =
  | 'MISSING_FIELDS'
  | 'INVALID_COORDINATES'
  | 'INVALID_TIMESTAMP'
  | 'TIMESTAMP_TOO_OLD'
  | 'INVALID_SEQUENCE';

export type ValidationResult =
  | { ok: true; value: ValidLocation }
  | { ok: false; error: ValidationError; message: string };

const SECONDS_THRESHOLD = 1e12; // epoch values below this are seconds

export const isValidLatLng = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' &&
  typeof lng === 'number' &&
  Number.isFinite(lat) &&
  Number.isFinite(lng) &&
  lat >= -90 &&
  lat <= 90 &&
  lng >= -180 &&
  lng <= 180;

/**
 * Validates a GPS payload. Keeps the legacy contract (driverId, lat, lng
 * required as numbers) and adds optional `ts` / `seq`.
 */
export const validateLocationPayload = (
  data: RawLocationPayload | undefined | null,
  now: number,
  cfg: Pick<LocationConfig, 'maxPacketAgeMs' | 'maxFutureSkewMs'>,
): ValidationResult => {
  const { driverId, lat, lng, ts, seq } = data || {};
  if (!driverId || typeof driverId !== 'string' || typeof lat !== 'number' || typeof lng !== 'number')
    return {
      ok: false,
      error: 'MISSING_FIELDS',
      message: 'driverId, lat (number), lng (number) are required',
    };
  if (!isValidLatLng(lat, lng))
    return {
      ok: false,
      error: 'INVALID_COORDINATES',
      message: 'lat must be within -90..90 and lng within -180..180 (finite numbers)',
    };

  let orderTs = now;
  if (ts !== undefined && ts !== null) {
    const n = typeof ts === 'string' && ts.trim() !== '' ? Number(ts) : ts;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0)
      return { ok: false, error: 'INVALID_TIMESTAMP', message: 'ts must be epoch ms' };
    const ms = n < SECONDS_THRESHOLD ? Math.round(n * 1000) : Math.round(n);
    if (now - ms > cfg.maxPacketAgeMs)
      return { ok: false, error: 'TIMESTAMP_TOO_OLD', message: 'GPS fix is too old' };
    orderTs = Math.min(ms, now + cfg.maxFutureSkewMs);
  }

  let orderSeq: number | null = null;
  if (seq !== undefined && seq !== null) {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)
      return { ok: false, error: 'INVALID_SEQUENCE', message: 'seq must be a non-negative integer' };
    orderSeq = seq;
  }

  return { ok: true, value: { driverId, lat, lng, ts: orderTs, seq: orderSeq } };
};
