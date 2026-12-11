import { describe, expect, it } from 'vitest';
import { formatBytes, formatRelativeTime, freshness, middleEllipsis } from '../format';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('formatBytes', () => {
  it('renders 0 B and sub-kilobyte values as whole bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(999)).toBe('999 B');
  });

  it('switches units at the decimal 1000 boundaries', () => {
    expect(formatBytes(1000)).toBe('1.0 KB');
    expect(formatBytes(999_949)).toBe('999.9 KB');
    expect(formatBytes(1_000_000)).toBe('1.0 MB');
    expect(formatBytes(1_000_000_000)).toBe('1.0 GB');
    expect(formatBytes(1_000_000_000_000)).toBe('1.0 TB');
  });

  it('promotes to the next unit when rounding would reach 1000', () => {
    expect(formatBytes(999_950)).toBe('1.0 MB');
    expect(formatBytes(999_950_000)).toBe('1.0 GB');
  });

  it('keeps TB as the largest unit', () => {
    expect(formatBytes(1e15)).toBe('1000.0 TB');
  });

  it('formats mockup-scale sizes with one decimal', () => {
    expect(formatBytes(18_400_000_000)).toBe('18.4 GB');
  });

  it('renders null sizes as an em dash', () => {
    expect(formatBytes(null)).toBe('—');
  });

  it('prefixes "up to " when requested', () => {
    expect(formatBytes(18_400_000_000, { upTo: true })).toBe('up to 18.4 GB');
    expect(formatBytes(0, { upTo: true })).toBe('up to 0 B');
  });

  it('keeps the em dash for null even with the up-to prefix', () => {
    expect(formatBytes(null, { upTo: true })).toBe('—');
  });

  it('rejects negative or non-finite byte counts', () => {
    expect(() => formatBytes(-1)).toThrow(RangeError);
    expect(() => formatBytes(Number.NaN)).toThrow(RangeError);
  });
});

describe('formatRelativeTime', () => {
  const now = Date.UTC(2026, 11, 9);

  it('renders anything under a day as Today', () => {
    expect(formatRelativeTime(now, now)).toBe('Today');
    expect(formatRelativeTime(now - 23 * HOUR, now)).toBe('Today');
  });

  it('treats future timestamps as Today', () => {
    expect(formatRelativeTime(now + DAY, now)).toBe('Today');
  });

  it('uses singular and plural day counts', () => {
    expect(formatRelativeTime(now - DAY, now)).toBe('1 day ago');
    expect(formatRelativeTime(now - 2 * DAY, now)).toBe('2 days ago');
    expect(formatRelativeTime(now - 29 * DAY, now)).toBe('29 days ago');
  });

  it('switches to months at 30 days and years at 365 days', () => {
    expect(formatRelativeTime(now - 30 * DAY, now)).toBe('1 month ago');
    expect(formatRelativeTime(now - 60 * DAY, now)).toBe('2 months ago');
    expect(formatRelativeTime(now - 365 * DAY, now)).toBe('1 year ago');
    expect(formatRelativeTime(now - 800 * DAY, now)).toBe('2 years ago');
  });

  it('accepts Date objects as well as epoch milliseconds', () => {
    expect(formatRelativeTime(new Date(now - 2 * DAY), new Date(now))).toBe('2 days ago');
  });
});

describe('freshness', () => {
  const now = Date.UTC(2026, 11, 9, 12);
  const ttl = 24 * HOUR;

  it('matches the spec text for a 3 h old scan', () => {
    const result = freshness(now - 3 * HOUR, now, ttl);

    expect(result).toEqual({
      ageText: 'Scanned 3 h ago',
      remainingText: 'fresh for 21 h',
      expired: false,
    });
    expect(`${result.ageText} · ${result.remainingText}`).toBe('Scanned 3 h ago · fresh for 21 h');
  });

  it('reports expired at exactly the TTL', () => {
    const result = freshness(now - ttl, now, ttl);

    expect(result.expired).toBe(true);
    expect(result.remainingText).toBe('expired');
  });

  it('reports expired after the TTL', () => {
    expect(freshness(now - 25 * HOUR, now, ttl).expired).toBe(true);
  });

  it('is not expired one millisecond before the TTL', () => {
    expect(freshness(now - ttl + 1, now, ttl).expired).toBe(false);
  });

  it('shows minutes for remaining time under an hour', () => {
    const result = freshness(now - (23 * HOUR + 59 * MINUTE), now, ttl);

    expect(result.expired).toBe(false);
    expect(result.remainingText).toBe('fresh for 1 min');
  });

  it('says "just now" for scans under a minute old', () => {
    expect(freshness(now - 30_000, now, ttl).ageText).toBe('Scanned just now');
  });

  it('treats a scan timestamped in the future as age zero', () => {
    const result = freshness(now + HOUR, now, ttl);

    expect(result.ageText).toBe('Scanned just now');
    expect(result.expired).toBe(false);
  });

  it('rejects a non-positive TTL', () => {
    expect(() => freshness(now, now, 0)).toThrow(RangeError);
    expect(() => freshness(now, now, -1)).toThrow(RangeError);
  });
});

describe('middleEllipsis', () => {
  const deep = '/Users/mike/Documents/_dev/cdiskutil/src/lib/format/format.ts';

  it('returns short input unchanged', () => {
    expect(middleEllipsis('src/a.ts', 30)).toBe('src/a.ts');
    expect(middleEllipsis('src/a.ts', 8)).toBe('src/a.ts');
  });

  it('keeps the first and last segments of a long absolute path', () => {
    expect(middleEllipsis(deep, 30)).toBe('/Users/…/format.ts');
  });

  it('never exceeds max, even when both end segments are long', () => {
    const longEnds = 'averyveryverylongdirectoryname/anotherextremelylongsegmentname.tsx';

    const result = middleEllipsis(longEnds, 20);

    expect(result.length).toBeLessThanOrEqual(20);
    expect(result.startsWith('aver')).toBe(true);
    expect(result).toContain('/…/');
    expect(result.endsWith('.tsx')).toBe(true);
  });

  it('never exceeds max across many paths and limits', () => {
    const paths = [
      deep,
      'a/b',
      '/x',
      'one/two/three/four/five',
      'a-very-long-name-without-slashes.txt',
      '//double//slash//',
    ];
    for (const path of paths) {
      for (let max = 1; max <= path.length + 2; max += 1) {
        expect(middleEllipsis(path, max).length).toBeLessThanOrEqual(max);
      }
    }
  });

  it('falls back to a middle ellipsis for single-segment names', () => {
    const result = middleEllipsis('a-very-long-name-without-slashes.txt', 12);

    expect(result.length).toBe(12);
    expect(result.startsWith('a-ver')).toBe(true);
    expect(result).toContain('…');
  });

  it('rejects a max below 1', () => {
    expect(() => middleEllipsis(deep, 0)).toThrow(RangeError);
    expect(() => middleEllipsis(deep, 2.5)).toThrow(RangeError);
  });
});
