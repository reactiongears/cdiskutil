// Agent-host request handling over a port-rpc endpoint. index.ts picks the port (Electron
// parentPort or Node IPC); everything else lives here so it runs over an in-memory pair in tests.
import {
  AgentHostRequestSchema,
  type AgentHostMessage,
  type AgentHostRequest,
} from '@shared/contracts';
import { createRpcEndpoint, RpcError, type RpcEndpoint, type RpcPort } from '@node/rpc/port-rpc';
import { AgentSessions, type SessionOutcome } from './sessions';

export type AgentHostEndpoint = RpcEndpoint<AgentHostRequest, never, never, AgentHostMessage>;

export interface AgentHostServiceOptions {
  port: RpcPort;
  sessions?: AgentSessions;
}

export interface AgentHostService {
  endpoint: AgentHostEndpoint;
  sessions: AgentSessions;
  dispose(): void;
}

function toMessage(requestId: string, outcome: SessionOutcome): AgentHostMessage {
  return outcome.ok
    ? { type: 'summary', requestId, summary: outcome.summary }
    : { type: 'error', requestId, error: outcome.error };
}

export function startAgentHostService(options: AgentHostServiceOptions): AgentHostService {
  const sessions = options.sessions ?? new AgentSessions();
  const endpoint: AgentHostEndpoint = createRpcEndpoint<
    AgentHostRequest,
    never,
    never,
    AgentHostMessage
  >({
    port: options.port,
    requestSchema: AgentHostRequestSchema,
    handler: async (req, ctx): Promise<AgentHostMessage> => {
      switch (req.type) {
        case 'ping':
          return { type: 'pong', nonce: req.nonce };
        case 'configure':
          try {
            sessions.configure(req.config);
          } catch (e) {
            throw new RpcError('VALIDATION_FAILED', e instanceof Error ? e.message : 'bad config');
          }
          return { type: 'configured', requestId: req.requestId };
        case 'auth_status':
          return {
            type: 'auth_result',
            requestId: req.requestId,
            state: await sessions.authStatus(req.force === true),
          };
        case 'summary_worktree':
          return toMessage(req.requestId, await sessions.summarizeWorktree(req.item, ctx.signal));
        case 'summary_docker':
          return toMessage(req.requestId, await sessions.readDocker(req.item, ctx.signal));
        case 'summarize':
          throw new RpcError('VALIDATION_FAILED', 'use summary_worktree or summary_docker');
        case 'chat_send':
        case 'chat_abort':
          // Chat sessions arrive with CDU031.
          throw new RpcError('AGENT_UNAVAILABLE', 'chat is not available yet');
      }
    },
  });

  endpoint.emit({ type: 'ready' });

  return {
    endpoint,
    sessions,
    dispose() {
      endpoint.close();
    },
  };
}
