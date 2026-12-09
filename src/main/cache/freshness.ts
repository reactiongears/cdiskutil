import { CACHE_TTL_MS } from '@shared/contracts/policy';

/**
 * A cached scan row is reusable while it is younger than the TTL (24 h, spec 4 and 5.6).
 * A row dated in the future (clock moved backwards) is treated as stale so it gets rescanned.
 * Both arguments are epoch milliseconds; `now` is injected so tests can fake the clock.
 */
export function isFresh(scannedAt: number, now: number, ttlMs: number = CACHE_TTL_MS): boolean {
  const age = now - scannedAt;
  return age >= 0 && age < ttlMs;
}
