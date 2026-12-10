import { describe, expect, it } from 'vitest';
import { computeInstallId } from '../install-id';

describe('computeInstallId', () => {
  it('combines the version with the executable file identity', () => {
    expect(computeInstallId('/x', '0.1.0', () => ({ dev: 16777230, ino: 4242 }))).toBe(
      '0.1.0:16777230:4242',
    );
  });

  it('changes when the executable is replaced', () => {
    const a = computeInstallId('/x', '0.1.0', () => ({ dev: 1, ino: 1 }));
    const b = computeInstallId('/x', '0.1.0', () => ({ dev: 1, ino: 2 }));
    expect(a).not.toBe(b);
  });

  it('returns undefined when the executable cannot be read', () => {
    expect(
      computeInstallId('/x', '0.1.0', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
  });
});
