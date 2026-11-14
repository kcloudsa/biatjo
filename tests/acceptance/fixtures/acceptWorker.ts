/**
 * A separate Node.js process acting as one backend instance: its own
 * MongoDB connection and AcceptanceService. Driven over IPC by
 * tests/acceptance/races.test.ts (scenario F). Each job waits until a shared
 * wall-clock start time so both processes fire together.
 */
import mongoose from 'mongoose';
import { AcceptanceService } from '../../../src/acceptance/AcceptanceService';

const service = new AcceptanceService();

process.on('message', async (m: any) => {
  if (m.cmd === 'exit') {
    await mongoose.disconnect();
    process.exit(0);
  }
  if (m.cmd !== 'race') return;
  const results: string[] = [];
  for (const job of m.jobs as { tripId: string; captainId: string; startAt: number }[]) {
    const wait = job.startAt - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const o = await service.acceptTrip({ tripId: job.tripId, captainId: job.captainId, amount: 20, channel: 'socket' });
    results.push(o.result);
  }
  process.send?.({ id: m.id, results });
});

mongoose
  .connect(process.env.TEST_DB_URI as string)
  .then(() => process.send?.({ id: 0, ready: true }))
  .catch((e) => {
    console.error(e); // eslint-disable-line no-console
    process.exit(1);
  });
