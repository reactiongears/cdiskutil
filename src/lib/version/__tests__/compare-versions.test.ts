import { describe, expect, it } from 'vitest';
import { compareVersions } from '../compare-versions';

describe('compareVersions', () => {
  it('compares numerically per segment', () => {
    expect(compareVersions('2.1.311', '2.1.311')).toBe(0);
    expect(compareVersions('2.1.310', '2.1.311')).toBeLessThan(0);
    expect(compareVersions('2.10.0', '2.9.9')).toBeGreaterThan(0);
    expect(compareVersions('2.1', '2.1.0')).toBe(0);
  });
});
