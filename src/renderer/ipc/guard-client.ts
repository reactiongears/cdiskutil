import type { CduClient } from './client';

const EVENT_SUBSCRIPTION = /^on[A-Z]/;

/**
 * Wraps the preload bridge so a rejected invoke (main has no handler, the channel threw, the
 * window is closing) becomes an `{ ok: false }` IpcResult like every other failure, instead of
 * an unhandled promise rejection. Event subscriptions pass through untouched.
 */
export function guardClient(client: CduClient): CduClient {
  const guarded: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(client)) {
    if (typeof member !== 'function' || EVENT_SUBSCRIPTION.test(name)) {
      guarded[name] = member;
      continue;
    }
    guarded[name] = async (...args: unknown[]) => {
      try {
        return await (member as (...rest: unknown[]) => Promise<unknown>)(...args);
      } catch {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: `${name} did not complete.`, retryable: true },
        };
      }
    };
  }
  return guarded as unknown as CduClient;
}
