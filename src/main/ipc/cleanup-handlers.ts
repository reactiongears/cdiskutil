// cleanup:execute, cleanup:cancel and cleanup:current, the cleanup:progress / cleanup:result
// event sink, and the quit guard. The gateway strict-parses every argument first, so the renderer
// sends only a planId and a confirmation token; everything else is resolved in main.
// Registered by the composition root (CDU032a).
import type { CleanupExecutor, CleanupExecutorDeps } from '../cleanup/executor';
import type { IpcGateway } from './gateway';

export interface CleanupHandlerDeps {
  executor: Pick<CleanupExecutor, 'execute' | 'cancel' | 'current'>;
}

export function registerCleanupHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: CleanupHandlerDeps,
): void {
  gateway.registerHandler('cleanup:execute', (args) => {
    const { runId } = deps.executor.execute({
      planId: args.planId,
      confirmationToken: args.confirmationToken,
    });
    return { runId };
  });
  gateway.registerHandler('cleanup:cancel', () => ({ cancelled: deps.executor.cancel() }));
  gateway.registerHandler('cleanup:current', () => deps.executor.current());
}

/** The executor's event callbacks, pushed to the main window through the gateway. */
export function cleanupEventSink(
  gateway: Pick<IpcGateway, 'emit'>,
): Pick<CleanupExecutorDeps, 'emitProgress' | 'emitResult'> {
  return {
    emitProgress: (progress) => {
      gateway.emit('cleanup:progress', progress);
    },
    emitResult: (result) => {
      gateway.emit('cleanup:result', result);
    },
  };
}

/** The part of Electron's `app` the quit guard uses. */
export interface QuitGuardApp {
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): unknown;
  removeListener(
    event: 'before-quit',
    listener: (event: { preventDefault(): void }) => void,
  ): unknown;
}

/**
 * Blocks before-quit while a cleanup run is active, so the app never exits between a command's
 * `started` and `final` audit rows. Quitting works normally once the run has ended. Returns a
 * function that removes the guard.
 */
export function installQuitGuard(
  app: QuitGuardApp,
  executor: Pick<CleanupExecutor, 'isRunning'>,
): () => void {
  const listener = (event: { preventDefault(): void }): void => {
    if (executor.isRunning()) event.preventDefault();
  };
  app.on('before-quit', listener);
  return () => {
    app.removeListener('before-quit', listener);
  };
}
