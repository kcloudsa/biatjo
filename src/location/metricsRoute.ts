import { timingSafeEqual } from 'crypto';
import { Router, type Request, type Response } from 'express';
import { getLocationRuntime } from './runtime';

const router = Router();

const tokenMatches = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * GET /api/location/metrics
 * Disabled (404) unless METRICS_TOKEN is set; requires header
 * `x-metrics-token: <METRICS_TOKEN>`.
 */
router.get('/metrics', async (req: Request, res: Response) => {
  const expected = process.env.METRICS_TOKEN;
  if (!expected) return res.status(404).end();
  const given = req.header('x-metrics-token') || '';
  if (!tokenMatches(given, expected)) return res.status(401).json({ error: 'unauthorized' });
  const rt = getLocationRuntime();
  if (!rt) return res.status(503).json({ error: 'location runtime not started' });
  let storeOk = true;
  try {
    await rt.store.ping();
  } catch {
    storeOk = false;
  }
  return res.json({
    instanceId: rt.instanceId,
    store: { kind: rt.store.kind, ok: storeOk },
    h3Resolution: rt.config.h3Resolution,
    ...rt.metrics.snapshot(),
    internal: rt.service.internalSizes(),
  });
});

export default router;
