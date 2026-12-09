import { create } from 'zustand';
import type { AppError, ScanProgress, ScanResult } from '@shared/contracts';

/** idle: nothing loaded yet; running: a scan is in flight; ready: a final result; failed: scan error. */
export type ScanStatus = 'idle' | 'running' | 'ready' | 'failed';

export interface ScanState {
  result: ScanResult | null;
  progress: ScanProgress | null;
  scannedAt: number | null;
  status: ScanStatus;
  lastError: AppError | null;
  /** True once scan:current has been read at launch. */
  currentLoaded: boolean;
  setCurrent: (current: {
    running: boolean;
    progress: ScanProgress | null;
    result: ScanResult | null;
  }) => void;
  setProgress: (progress: ScanProgress) => void;
  /** Applies a partial or final result; a final one clears progress and settles the status. */
  setResult: (result: ScanResult) => void;
  setStarting: () => void;
  setError: (error: AppError) => void;
}

function resultStatus(result: ScanResult): { status: ScanStatus; lastError: AppError | null } {
  if (!result.final) return { status: 'running', lastError: null };
  if (result.error) return { status: 'failed', lastError: result.error };
  return { status: 'ready', lastError: null };
}

export const useScanStore = create<ScanState>()((set) => ({
  result: null,
  progress: null,
  scannedAt: null,
  status: 'idle',
  lastError: null,
  currentLoaded: false,
  setCurrent: ({ running, progress, result }) => {
    set((state) => {
      const settled = result ? resultStatus(result) : null;
      return {
        result,
        progress: running ? progress : null,
        scannedAt: result ? result.scannedAt : state.scannedAt,
        status: running ? 'running' : (settled?.status ?? 'idle'),
        lastError: running ? null : (settled?.lastError ?? null),
        currentLoaded: true,
      };
    });
  },
  setProgress: (progress) => {
    set(
      progress.phase === 'failed'
        ? {
            progress,
            status: 'failed',
            lastError: { code: progress.error ?? 'INTERNAL', message: 'The scan failed.' },
          }
        : { progress, status: 'running', lastError: null },
    );
  },
  setResult: (result) => {
    const settled = resultStatus(result);
    set({
      result,
      scannedAt: result.scannedAt,
      status: settled.status,
      lastError: settled.lastError,
      ...(result.final ? { progress: null } : {}),
    });
  },
  setStarting: () => {
    set({ status: 'running', lastError: null });
  },
  setError: (error) => {
    set({ status: 'failed', lastError: error });
  },
}));
