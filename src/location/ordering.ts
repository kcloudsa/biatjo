import { haversineM } from './geo';
import type { LocationFix, UpdateOutcome } from './types';

/**
 * Reference implementation of the update decision. The in-memory store uses
 * it directly; the Redis store runs the same rules inside a Lua script
 * (store/redisScripts.ts). tests/location/store.contract.test.ts runs the
 * same cases against both stores to keep them identical.
 *
 * Ordering rules:
 *  - Same session and both fixes carry `seq`: compare seq (seq restarts are
 *    scoped to a session, so an app restart with seq=1 is not "stale").
 *  - Otherwise compare the ordering timestamp (device time or server time).
 *  - Equal => DUPLICATE, lower => STALE.
 * Plausibility: a jump longer than gpsJitterM at more than maxSpeedMps is
 * rejected, unless it is the maxConsecutiveRejects-th in a row (the previous
 * fix was probably the bad one).
 */
export interface OrderingState {
  duty: 'online' | 'offline';
  lat?: number;
  lng?: number;
  ts?: number;
  seq?: number | null;
  sessionId?: string;
  rejects: number;
}

export interface OrderingLimits {
  maxSpeedMps: number;
  gpsJitterM: number;
  maxConsecutiveRejects: number;
}

export const decideUpdate = (
  prev: OrderingState | undefined,
  fix: LocationFix,
  limits: OrderingLimits,
): { outcome: UpdateOutcome; rejects: number } => {
  if (!prev) return { outcome: 'NO_STATE', rejects: 0 };
  if (prev.duty !== 'online') return { outcome: 'NOT_ONLINE', rejects: prev.rejects };
  if (prev.ts !== undefined) {
    const sameSession = prev.sessionId === fix.sessionId;
    if (sameSession && fix.seq !== null && prev.seq !== null && prev.seq !== undefined) {
      if (fix.seq === prev.seq) return { outcome: 'DUPLICATE', rejects: prev.rejects };
      if (fix.seq < prev.seq) return { outcome: 'STALE', rejects: prev.rejects };
    } else {
      if (fix.ts < prev.ts) return { outcome: 'STALE', rejects: prev.rejects };
      if (fix.ts === prev.ts) return { outcome: 'DUPLICATE', rejects: prev.rejects };
    }
    if (prev.lat !== undefined && prev.lng !== undefined) {
      const dist = haversineM(prev.lat, prev.lng, fix.lat, fix.lng);
      const dt = Math.max((fix.ts - prev.ts) / 1000, 1);
      if (dist > limits.gpsJitterM && dist / dt > limits.maxSpeedMps) {
        const rejects = prev.rejects + 1;
        if (rejects < limits.maxConsecutiveRejects) return { outcome: 'IMPLAUSIBLE', rejects };
      }
    }
  }
  return { outcome: 'OK', rejects: 0 };
};
