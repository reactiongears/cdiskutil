/**
 * Pure display formatting helpers. No I/O, no platform imports.
 */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
const KILO = 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const NULL_TEXT = '—';
const ELLIPSIS = '…';

type Instant = Date | number;

function toMs(value: Instant): number {
  return value instanceof Date ? value.getTime() : value;
}

export interface FormatBytesOptions {
  /** Prefixes the result with "up to " (for upper-bound sizes). */
  upTo?: boolean;
}

/**
 * Formats a byte count with decimal (1000-based) units, e.g. `18.4 GB`.
 * `null` (unknown size) renders as an em dash.
 */
export function formatBytes(bytes: number | null, options: FormatBytesOptions = {}): string {
  if (bytes === null) return NULL_TEXT;
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError(`formatBytes: expected a finite, non-negative byte count, got ${bytes}`);
  }

  const text = scaleBytes(bytes);
  return options.upTo ? `up to ${text}` : text;
}

function scaleBytes(bytes: number): string {
  if (bytes < KILO) return `${Math.round(bytes)} B`;

  let index = 0;
  let value = bytes;
  while (value >= KILO && index < UNITS.length - 1) {
    value /= KILO;
    index += 1;
  }

  let rounded = Math.round(value * 10) / 10;
  // Rounding can push a value to 1000.0 (e.g. 999.96 KB); promote to the next unit.
  if (rounded >= KILO && index < UNITS.length - 1) {
    index += 1;
    value = bytes / KILO ** index;
    rounded = Math.round(value * 10) / 10;
  }
  return `${rounded.toFixed(1)} ${UNITS[index]}`;
}

/**
 * Relative age of `then` against `now`: `Today`, `1 day ago`, `2 days ago`,
 * `2 months ago`, `1 year ago`. Times in the future count as `Today`.
 */
export function formatRelativeTime(then: Instant, now: Instant): string {
  const diffMs = toMs(now) - toMs(then);
  const days = diffMs < DAY_MS ? 0 : Math.floor(diffMs / DAY_MS);

  if (days === 0) return 'Today';
  if (days < 30) return plural(days, 'day');
  if (days < 365) return plural(Math.floor(days / 30), 'month');
  return plural(Math.floor(days / 365), 'year');
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

export interface Freshness {
  /** e.g. `Scanned 3 h ago` */
  ageText: string;
  /** e.g. `fresh for 21 h`, or `expired` once the TTL has passed. */
  remainingText: string;
  /** True at exactly `ttlMs` of age and after. */
  expired: boolean;
}

/**
 * Describes how old a scan is and how long it stays fresh.
 * Join the two texts with ` · ` for display: `Scanned 3 h ago · fresh for 21 h`.
 */
export function freshness(scannedAt: Instant, now: Instant, ttlMs: number): Freshness {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`freshness: ttlMs must be a positive finite number, got ${ttlMs}`);
  }

  const ageMs = Math.max(0, toMs(now) - toMs(scannedAt));
  const expired = ageMs >= ttlMs;
  const ageText =
    ageMs < MINUTE_MS ? 'Scanned just now' : `Scanned ${formatDuration(ageMs)} ago`;
  const remainingText = expired ? 'expired' : `fresh for ${formatDuration(ttlMs - ageMs)}`;

  return { ageText, remainingText, expired };
}

/** Whole-unit duration: `N min` under an hour, `N h` under two days, then `N d`. */
function formatDuration(ms: number): string {
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)} min`;
  if (ms < 2 * DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  return `${Math.floor(ms / DAY_MS)} d`;
}

/**
 * Shortens a path to `first/…/last` so it fits in `max` characters.
 * Keeps the first and last segments where possible; falls back to a
 * middle ellipsis for single-segment strings. Short input is returned as-is.
 */
export function middleEllipsis(path: string, max: number): string {
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError(`middleEllipsis: max must be a positive integer, got ${max}`);
  }
  if (path.length <= max) return path;

  // A leading slash is kept as a prefix so the first real segment is the one shown.
  const absolute = path.startsWith('/');
  const prefix = absolute ? '/' : '';
  const segments = (absolute ? path.slice(1) : path).split('/');
  const budget = max - prefix.length - 3; // room for the '/…/' separator
  if (segments.length < 2 || budget < 2) return clip(path, max);

  let first = segments[0] ?? '';
  let last = segments[segments.length - 1] ?? '';

  if (first.length + last.length > budget) {
    let firstBudget = Math.min(first.length, Math.floor(budget / 2));
    let lastBudget = budget - firstBudget;
    if (last.length < lastBudget) {
      lastBudget = last.length;
      firstBudget = budget - lastBudget;
    }
    first = clip(first, firstBudget);
    last = clip(last, lastBudget);
  }

  return `${prefix}${first}/${ELLIPSIS}/${last}`;
}

/** Trims `s` to at most `n` characters with a middle ellipsis. */
function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  if (n <= 0) return '';
  if (n === 1) return ELLIPSIS;
  const head = Math.ceil((n - 1) / 2);
  const tail = Math.floor((n - 1) / 2);
  return `${s.slice(0, head)}${ELLIPSIS}${s.slice(s.length - tail)}`;
}
