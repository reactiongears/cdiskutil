import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { CHAT_TEXT_MAX, type AuthStatus } from '@shared/contracts';
import { useClaudeTool } from '../../hooks/use-claude-tool';
import { useClient } from '../../ipc/client';
import { useChatStore, type ChatMessage } from '../../state/chat-store';
import { AccessNotice, ChatEmptyState, type ChatAccess } from './chat-empty-state';
import { ChatMessageItem } from './chat-message';
import styles from './chat-panel.module.css';
import chat from './chat.module.css';

const EDIT_PLAN_DRAFT = 'Change the plan: ';

type AuthState = AuthStatus['state'] | 'checking';

function streamingMessage(
  order: readonly string[],
  messages: Readonly<Record<string, ChatMessage>>,
): ChatMessage | null {
  for (const id of order) {
    const message = messages[id];
    if (message && message.role === 'assistant' && message.status === 'streaming') return message;
  }
  return null;
}

function completionText(message: ChatMessage | undefined): string {
  if (message?.status === 'error') return 'Claude could not finish the reply.';
  if (message && message.planIds.length > 0) return 'Claude finished replying with a cleanup plan.';
  return 'Claude finished replying.';
}

// The dock (chat-dock.tsx) keeps one instance mounted across navigation, so the conversation
// kept here and in chatStore survives route changes.
export interface ChatPanelProps {
  /** Collapses the dock; when given, the header shows a collapse button. */
  onCollapse?: () => void;
}

export function ChatPanel({ onCollapse }: ChatPanelProps = {}): ReactNode {
  const client = useClient();
  const order = useChatStore((state) => state.order);
  const messages = useChatStore((state) => state.messages);
  const applyEvent = useChatStore((state) => state.applyEvent);
  const addUserMessage = useChatStore((state) => state.addUserMessage);

  const [auth, setAuth] = useState<AuthState>('checking');
  const [expired, setExpired] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const inputId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const userSeq = useRef(0);
  const previousStreamingId = useRef<string | null>(null);

  const streaming = streamingMessage(order, messages);
  const streamingId = streaming?.id ?? null;
  // Main allows one in-flight message: between chat:send and the first event, and while a reply
  // streams, sending is off.
  const awaitingStart = pendingId !== null && messages[pendingId] === undefined;
  const busy = sending || awaitingStart || streamingId !== null;

  const refreshAuth = useCallback(() => {
    client
      .authStatus()
      .then((result) => {
        setAuth(result.ok ? result.value.state : 'unavailable');
      })
      .catch(() => {
        setAuth('unavailable');
      });
  }, [client]);

  useEffect(() => {
    refreshAuth();
    window.addEventListener('focus', refreshAuth);
    return () => {
      window.removeEventListener('focus', refreshAuth);
    };
  }, [refreshAuth]);

  useEffect(
    () =>
      client.onChatEvent((event) => {
        applyEvent(event);
        if (event.type === 'error' && event.error.code === 'AUTH_REQUIRED') setExpired(true);
      }),
    [client, applyEvent],
  );

  // Completion is announced politely, once per reply; streamed text is not read out as it arrives.
  useEffect(() => {
    const previous = previousStreamingId.current;
    previousStreamingId.current = streamingId;
    if (streamingId) {
      setAnnouncement('');
    } else if (previous) {
      setAnnouncement(completionText(messages[previous]));
    }
  }, [streamingId, messages]);

  const lastText = streaming?.text.length ?? 0;
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }, [order.length, lastText, streamingId]);

  let access: ChatAccess;
  if (auth === 'checking') access = 'checking';
  else if (auth !== 'signed_in') access = auth === 'signed_out' ? 'signed_out' : 'unavailable';
  else access = expired ? 'expired' : 'ok';
  const canChat = access === 'ok';
  const claudeTool = useClaudeTool(access === 'unavailable');

  const send = useCallback(
    async (raw: string): Promise<void> => {
      const text = raw.trim();
      if (!text || !canChat || inFlight.current) return;
      inFlight.current = true;
      setSendError(null);
      setSending(true);
      userSeq.current += 1;
      addUserMessage(`user-${userSeq.current}`, text);
      setDraft('');
      try {
        const result = await client.chatSend({ text });
        if (result.ok) {
          setPendingId(result.value.messageId);
        } else if (result.error.code === 'AUTH_REQUIRED') {
          setExpired(true);
          setDraft((current) => current || text);
        } else {
          setSendError(result.error.message);
          setDraft((current) => current || text);
        }
      } catch {
        setSendError('The message could not be sent. Try again.');
        setDraft((current) => current || text);
      } finally {
        inFlight.current = false;
        setSending(false);
      }
    },
    [canChat, client, addUserMessage],
  );

  const stop = useCallback(async (): Promise<void> => {
    const messageId = streamingId ?? pendingId;
    if (!messageId) return;
    setPendingId(null);
    await client.chatAbort({ messageId }).catch(() => undefined);
    // Finalize locally so the input is never stuck waiting for an event that may not come.
    if (useChatStore.getState().messages[messageId]?.status === 'streaming') {
      applyEvent({ type: 'done', messageId });
    }
  }, [client, streamingId, pendingId, applyEvent]);

  const retryAccess = useCallback(() => {
    setExpired(false);
    refreshAuth();
  }, [refreshAuth]);

  const editPlan = useCallback(() => {
    setDraft((current) => current || EDIT_PLAN_DRAFT);
    inputRef.current?.focus();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send(draft);
  };

  const hasMessages = order.length > 0;
  const placeholder = canChat
    ? 'e.g. Remove every merged worktree older than 2 weeks'
    : 'Chat is unavailable';

  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#e8956f"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" />
        </svg>
        <h2 className={styles.title}>Ask Claude</h2>
        <span className={styles.note}>Your Claude subscription</span>
        {onCollapse ? (
          <button
            type="button"
            className={styles.collapse}
            aria-label="Collapse chat"
            aria-controls="chat-dock"
            title="Collapse chat"
            onClick={onCollapse}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 6l6 6-6 6" />
            </svg>
          </button>
        ) : null}
      </div>

      <div className={styles.transcript} ref={transcriptRef}>
        {hasMessages ? (
          <ol className={chat.messages} aria-label="Conversation">
            {order.map((id) => {
              const message = messages[id];
              return message ? (
                <ChatMessageItem key={id} message={message} onEditPlan={editPlan} />
              ) : null;
            })}
          </ol>
        ) : (
          <ChatEmptyState
            access={access}
            onPick={(text) => {
              void send(text);
            }}
            onRetry={retryAccess}
            claude={claudeTool}
          />
        )}
      </div>

      <div className={styles.footer}>
        {hasMessages && access !== 'ok' && access !== 'checking' ? (
          <AccessNotice access={access} onRetry={retryAccess} claude={claudeTool} />
        ) : null}
        {sendError ? (
          <p className={chat.sendError} role="alert">
            {sendError}
          </p>
        ) : null}
        <label htmlFor={inputId} className={chat.srOnly}>
          Message Claude
        </label>
        <div className={styles.composer}>
          <textarea
            id={inputId}
            ref={inputRef}
            className={styles.input}
            rows={2}
            maxLength={CHAT_TEXT_MAX}
            placeholder={placeholder}
            value={draft}
            disabled={!canChat}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
            onKeyDown={onKeyDown}
          />
          {busy ? (
            <button
              type="button"
              className={styles.stop}
              aria-label="Stop"
              disabled={streamingId === null && pendingId === null}
              onClick={() => {
                void stop();
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect x="5" y="5" width="14" height="14" rx="2" />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            className={styles.send}
            aria-label="Send"
            disabled={!canChat || busy || draft.trim() === ''}
            onClick={() => {
              void send(draft);
            }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              aria-hidden="true"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          </button>
        </div>
        <div className={chat.srOnly} aria-live="polite" role="status">
          {announcement}
        </div>
      </div>
    </div>
  );
}
