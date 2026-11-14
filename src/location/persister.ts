import { BoundedMap } from './bounded';
import type { LocationConfig } from './config';
import type { LocationMetrics } from './metrics';
import type { LocationSink, SnapshotItem } from './sink';

/**
 * Coalescing snapshot writer.
 *
 * Keeps only the latest fix per captain in a size-capped map and flushes it
 * to MongoDB with bulkWrite every persistIntervalMs. Raw GPS packets never
 * reach the database: N packets per captain between flushes become one write.
 * If MongoDB is slow or down, unflushed entries stay in the same bounded map
 * (one per captain) and newer fixes replace them, so memory cannot grow
 * beyond maxTrackedCaptains entries. Only one flush runs at a time.
 *
 * Durability contract: on a crash, at most persistIntervalMs of position
 * history is lost; the current position is rebuilt from the next GPS packet.
 */
export class SnapshotPersister {
  private readonly pending: BoundedMap<string, SnapshotItem>;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly sink: LocationSink,
    private readonly cfg: Pick<LocationConfig, 'persistBatchSize' | 'maxTrackedCaptains' | 'persistIntervalMs'>,
    private readonly metrics: LocationMetrics,
  ) {
    this.pending = new BoundedMap(cfg.maxTrackedCaptains);
  }

  get pendingCount() {
    return this.pending.size;
  }

  record(item: SnapshotItem): void {
    if (this.cfg.persistIntervalMs <= 0) return;
    const prev = this.pending.get(item.captainId);
    if (prev && prev.receivedAt >= item.receivedAt) return;
    this.pending.set(item.captainId, item);
  }

  /** Flushes everything pending. Concurrent calls share the same flush. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.entries()].map(([, v]) => v);
    this.pending.clear();
    for (let i = 0; i < batch.length; i += this.cfg.persistBatchSize) {
      const chunk = batch.slice(i, i + this.cfg.persistBatchSize);
      try {
        await this.sink.writeDriverSnapshots(chunk);
        this.metrics.inc('mongoSnapshotWrites', chunk.length);
      } catch (err) {
        this.metrics.inc('persistErrors');
        // Put back what failed unless a newer fix arrived meanwhile.
        for (const it of batch.slice(i)) this.record(it);
        throw err;
      }
    }
  }
}
