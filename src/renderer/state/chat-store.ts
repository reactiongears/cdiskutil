import { create } from 'zustand';
import type { AppError, ChatEvent } from '@shared/contracts';

export type ChatToolStatus = 'running' | 'ok' | 'failed';
export type ChatMessageStatus = 'streaming' | 'done' | 'error';

export interface ChatToolCall {
  toolUseId: string;
  name: string;
  status: ChatToolStatus;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  status: ChatMessageStatus;
  tools: readonly ChatToolCall[];
  /** Plans the message proposed, in arrival order; the card fetches each via plan:get. */
  planIds: readonly string[];
  error: AppError | null;
}

export interface ChatState {
  /** Message ids in first-seen order. */
  order: readonly string[];
  messages: Readonly<Record<string, ChatMessage>>;
}

export const initialChatState: ChatState = { order: [], messages: {} };

function newAssistantMessage(id: string): ChatMessage {
  return {
    id,
    role: 'assistant',
    text: '',
    status: 'streaming',
    tools: [],
    planIds: [],
    error: null,
  };
}

/**
 * Pure reducer over chat events. Events are routed by messageId, so interleaved streams never
 * mix. A message finalized by `done` or `error` ignores any later event.
 */
export function chatReducer(state: ChatState, event: ChatEvent): ChatState {
  const existing = state.messages[event.messageId];
  if (existing && existing.status !== 'streaming') return state;
  const current = existing ?? newAssistantMessage(event.messageId);

  let next: ChatMessage;
  switch (event.type) {
    case 'message_start':
      next = current;
      break;
    case 'text_delta':
      next = { ...current, text: current.text + event.text };
      break;
    case 'tool_use':
      next = {
        ...current,
        tools: [
          ...current.tools,
          { toolUseId: event.toolUseId, name: event.name, status: 'running' },
        ],
      };
      break;
    case 'tool_result':
      next = {
        ...current,
        tools: current.tools.map((tool) =>
          tool.toolUseId === event.toolUseId
            ? { ...tool, status: event.ok ? 'ok' : 'failed' }
            : tool,
        ),
      };
      break;
    case 'plan':
      next = current.planIds.includes(event.planId)
        ? current
        : { ...current, planIds: [...current.planIds, event.planId] };
      break;
    case 'error':
      next = { ...current, status: 'error', error: event.error };
      break;
    case 'done':
      next = { ...current, status: 'done' };
      break;
  }

  return {
    order: existing ? state.order : [...state.order, event.messageId],
    messages: { ...state.messages, [event.messageId]: next },
  };
}

export interface ChatStoreState extends ChatState {
  applyEvent: (event: ChatEvent) => void;
  addUserMessage: (id: string, text: string) => void;
  reset: () => void;
}

export const useChatStore = create<ChatStoreState>()((set) => ({
  ...initialChatState,
  applyEvent: (event) => {
    set((state) => chatReducer(state, event));
  },
  addUserMessage: (id, text) => {
    set((state) =>
      state.messages[id]
        ? state
        : {
            order: [...state.order, id],
            messages: {
              ...state.messages,
              [id]: {
                id,
                role: 'user',
                text,
                status: 'done',
                tools: [],
                planIds: [],
                error: null,
              },
            },
          },
    );
  },
  reset: () => {
    set(initialChatState);
  },
}));
