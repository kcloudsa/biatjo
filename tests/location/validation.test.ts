import { DEFAULT_LOCATION_CONFIG } from '../../src/location/config';
import { validateLocationPayload } from '../../src/location/validation';

const now = 1_800_000_000_000;
const v = (p: any) => validateLocationPayload(p, now, DEFAULT_LOCATION_CONFIG);

describe('validateLocationPayload', () => {
  it('accepts the legacy payload and uses server time', () => {
    const r = v({ driverId: 'd1', lat: 31.9, lng: 35.9 });
    expect(r).toEqual({ ok: true, value: { driverId: 'd1', lat: 31.9, lng: 35.9, ts: now, seq: null } });
  });

  it.each([
    [{ lat: 1, lng: 1 }, 'MISSING_FIELDS'],
    [{ driverId: 'd', lat: '1', lng: 1 }, 'MISSING_FIELDS'],
    [{ driverId: 'd', lat: NaN, lng: 1 }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: Infinity, lng: 1 }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: 1, lng: -Infinity }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: 90.0001, lng: 1 }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: -91, lng: 1 }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: 1, lng: 180.5 }, 'INVALID_COORDINATES'],
    [{ driverId: 'd', lat: 1, lng: 1, ts: 'abc' }, 'INVALID_TIMESTAMP'],
    [{ driverId: 'd', lat: 1, lng: 1, ts: -5 }, 'INVALID_TIMESTAMP'],
    [{ driverId: 'd', lat: 1, lng: 1, ts: now - 3 * 60_000 }, 'TIMESTAMP_TOO_OLD'],
    [{ driverId: 'd', lat: 1, lng: 1, seq: 1.5 }, 'INVALID_SEQUENCE'],
    [{ driverId: 'd', lat: 1, lng: 1, seq: -1 }, 'INVALID_SEQUENCE'],
  ])('rejects %j with %s', (payload, code) => {
    const r = v(payload);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(code);
  });

  it('accepts boundary coordinates', () => {
    expect(v({ driverId: 'd', lat: 90, lng: 180 }).ok).toBe(true);
    expect(v({ driverId: 'd', lat: -90, lng: -180 }).ok).toBe(true);
  });

  it('accepts ts in seconds and clamps future device clocks', () => {
    const sec = v({ driverId: 'd', lat: 1, lng: 1, ts: Math.floor((now - 5000) / 1000) });
    expect(sec.ok && sec.value.ts).toBe(Math.floor((now - 5000) / 1000) * 1000);
    const fut = v({ driverId: 'd', lat: 1, lng: 1, ts: now + 10 * 60_000 });
    expect(fut.ok && fut.value.ts).toBe(now + DEFAULT_LOCATION_CONFIG.maxFutureSkewMs);
  });
});
