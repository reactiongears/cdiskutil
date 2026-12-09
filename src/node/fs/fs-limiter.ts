// One process-wide limiter for filesystem operations (spec 4.2). Every size walk shares
// `fsLimiter`, so several concurrent walks never exceed FS_CONCURRENCY in-flight fs calls.

export const FS_CONCURRENCY = 32;

export interface FsLimiterStats {
  limit: number;
  active: number;
  queued: number;
  /** Highest number of tasks that ran at the same time. */
  peak: number;
}

export class FsLimiter {
  private active = 0;
  private peak = 0;
  private readonly queue: Array<() => void> = [];

  constructor(readonly limit: number = FS_CONCURRENCY) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('FsLimiter limit must be a positive integer');
    }
  }

  /** Runs `fn` once a slot is free. Always releases the slot, including when `fn` throws. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  stats(): FsLimiterStats {
    return { limit: this.limit, active: this.active, queued: this.queue.length, peak: this.peak };
  }

  resetPeak(): void {
    this.peak = this.active;
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      if (this.active > this.peak) this.peak = this.active;
      return Promise.resolve();
    }
    // The slot is handed over by release(), so `active` stays unchanged.
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.active -= 1;
  }
}

/** The shared limiter used by every walk unless a test injects its own. */
export const fsLimiter = new FsLimiter();
