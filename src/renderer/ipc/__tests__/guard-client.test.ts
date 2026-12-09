import { describe, expect, it, vi } from 'vitest';
import type { CduClient } from '../client';
import { guardClient } from '../guard-client';

describe('guardClient', () => {
  it('turns a rejected invoke into an INTERNAL failure result', async () => {
    const raw = { scanCurrent: vi.fn().mockRejectedValue(new Error('No handler registered')) };
    const client = guardClient(raw as unknown as CduClient);
    const outcome = await client.scanCurrent();
    expect(outcome).toEqual({
      ok: false,
      error: { code: 'INTERNAL', message: 'scanCurrent did not complete.', retryable: true },
    });
  });

  it('passes arguments and successful results through', async () => {
    const scanStart = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
    const client = guardClient({ scanStart } as unknown as CduClient);
    await expect(client.scanStart({ force: true })).resolves.toEqual({
      ok: true,
      value: { status: 'started' },
    });
    expect(scanStart).toHaveBeenCalledWith({ force: true });
  });

  it('leaves event subscriptions untouched', () => {
    const off = vi.fn();
    const onScanProgress = vi.fn().mockReturnValue(off);
    const client = guardClient({ onScanProgress } as unknown as CduClient);
    expect(client.onScanProgress(() => undefined)).toBe(off);
    expect(client.onScanProgress).toBe(onScanProgress);
  });
});
