// Agent-host request handling over a port-rpc endpoint. index.ts picks the port (Electron
// parentPort or Node IPC); everything else lives here so it runs over an in-memory pair in tests.
import {
  AgentHostRequestSchema,
  ChatToolReplySchema,
  type AgentHostMessage,
  type AgentHostRequest,
  type ChatToolReply,
  type ChatToolRequest,
} from '@shared/contracts';
import { createRpcEndpoint, RpcError, type RpcEndpoint, type RpcPort } from '@node/rpc/port-rpc';
import { ChatManager } from './chat-session';
import { CHAT_TOOL_RPC_TIMEOUT_MS } from './chat-tools';
import { AgentSessions, type SessionOutcome } from './sessions';

/** Chat tool calls go to main as requests; everything else this side sends is a reply or event. */
export type AgentHostEndpoint = RpcEndpoint<
  AgentHostRequest,
  ChatToolReply,
  never,
  AgentHostMessage | ChatToolRequest
>;

export interface AgentHostServiceOptions {
  port: RpcPort;
  sessions?: AgentSessions;
}

export interface AgentHostService {
  endpoint: AgentHostEndpoint;
  sessions: AgentSessions;
  chat: ChatManager;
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
    ChatToolReply,
    never,
    AgentHostMessage | ChatToolRequest
  >({
    port: options.port,
    requestSchema: AgentHostRequestSchema,
    responseSchema: ChatToolReplySchema,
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
        case 'chat_send': {
          const started = chat.start(req.messageId, req.text);
          if (!started.ok) {
            throw new RpcError(started.error.code, started.error.message, started.error.retryable);
          }
          return { type: 'chat_ack', messageId: req.messageId, active: true };
        }
        case 'chat_abort':
          return { type: 'chat_ack', messageId: req.messageId, active: chat.abort(req.messageId) };
      }
    },
  });

  const chat = new ChatManager({
    sessions,
    emit: (event) => endpoint.emit({ type: 'chat_event', event }),
    call: (request, signal) =>
      endpoint.request(request, {
        timeoutMs: CHAT_TOOL_RPC_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      }),
  });

  endpoint.emit({ type: 'ready' });

  return {
    endpoint,
    sessions,
    chat,
    dispose() {
      chat.dispose();
      endpoint.close();
    },
  };
}
