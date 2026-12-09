import { useEffect, useState } from 'react';
import type { ToolStatus } from '@shared/contracts';
import { useClient } from '../ipc/client';

/**
 * The claude entry of tools:status, fetched once `enabled` turns true (used to explain why the
 * agent is unavailable). null until known or when the call fails.
 */
export function useClaudeTool(enabled: boolean): ToolStatus | null {
  const client = useClient();
  const [tool, setTool] = useState<ToolStatus | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    client
      .toolsStatus()
      .then((result) => {
        if (!cancelled && result.ok) setTool(result.value.claude);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, enabled]);
  return tool;
}
