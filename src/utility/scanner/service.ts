// Scanner request handling over a port-rpc endpoint. index.ts picks the port (Electron
// parentPort or Node IPC); everything else lives here so it can run over an in-memory pair.
import { ScannerRequestSchema, type ScannerMessage, type ScannerRequest } from '@shared/contracts';
import { sweepScratchDirs } from '@node/fs/scratch-dir';
import { createRpcEndpoint, RpcError, type RpcEndpoint, type RpcPort } from '@node/rpc/port-rpc';
import { defaultPipelineDeps, runScanPipeline, type PipelineDeps } from './pipeline';

export type ScannerEndpoint = RpcEndpoint<ScannerRequest, never, never, ScannerMessage>;

export interface ScannerServiceOptions {
  port: RpcPort;
  deps?: PipelineDeps;
  /** Removes leftover scratch dirs; defaults to sweepScratchDirs. Failures are logged and ignored. */
  sweep?: () => Promise<unknown>;
}

export interface ScannerService {
  endpoint: ScannerEndpoint;
  /** Resolves once the startup sweep finished and `ready` was sent. */
  ready: Promise<void>;
  dispose(): void;
}

export function startScannerService(options: ScannerServiceOptions): ScannerService {
  const deps = options.deps ?? defaultPipelineDeps;
  const sweep = options.sweep ?? (() => sweepScratchDirs());
  const active = new Map<string, AbortController>();

  const endpoint: ScannerEndpoint = createRpcEndpoint<ScannerRequest, never, never, ScannerMessage>(
    {
      port: options.port,
      requestSchema: ScannerRequestSchema,
      handler: async (req, ctx): Promise<ScannerMessage> => {
        switch (req.type) {
          case 'ping':
            return { type: 'pong', nonce: req.nonce };
          case 'cancel':
            active.get(req.requestId)?.abort();
            return {
              type: 'error',
              requestId: req.requestId,
              error: { code: 'CANCELLED', message: 'scan cancelled' },
            };
          case 'scan': {
            if (active.size > 0) throw new RpcError('BUSY', 'a scan is already running', true);
            const controller = new AbortController();
            const abort = (): void => controller.abort();
            ctx.signal.addEventListener('abort', abort, { once: true });
            active.set(req.requestId, controller);
            try {
              const outcome = await runScanPipeline(
                req,
                {
                  onProgress: (progress) =>
                    ctx.emit({ type: 'progress', requestId: req.requestId, progress }),
                  onPartial: (result) =>
                    ctx.emit({ type: 'partial', requestId: req.requestId, result }),
                },
                controller.signal,
                deps,
              );
              if (outcome.cancelled) throw new RpcError('CANCELLED', 'scan cancelled');
              return { type: 'result', requestId: req.requestId, result: outcome.result };
            } finally {
              active.delete(req.requestId);
              ctx.signal.removeEventListener('abort', abort);
            }
          }
        }
      },
    },
  );

  const ready = (async () => {
    try {
      await sweep();
    } catch {
      // A failed sweep only leaves temp dirs behind; the scanner still works. Logged without
      // the error text, which can carry paths.
      console.warn('scanner: startup scratch-dir sweep failed; leftover temp dirs may remain');
    }
    endpoint.emit({ type: 'ready' });
  })();

  return {
    endpoint,
    ready,
    dispose() {
      for (const controller of active.values()) controller.abort();
      endpoint.close();
    },
  };
}
