import type { ReactNode } from 'react';
import type { ChatMessage, ChatToolCall, ChatToolStatus } from '../../state/chat-store';
import { PlanCard } from './plan-card';
import { SafeMarkdown } from './safe-markdown';
import styles from './chat.module.css';

const TOOL_LABEL: Record<string, string> = {
  list_items: 'Listing items',
  get_item_details: 'Checking item details',
  plan_cleanup: 'Building a plan',
};

const STATUS_TEXT: Record<ChatToolStatus, string> = {
  running: 'working…',
  ok: 'done',
  failed: 'failed',
};

function toolLabel(name: string): string {
  return TOOL_LABEL[name] ?? name.replaceAll('_', ' ');
}

function ToolChip({ tool }: { tool: ChatToolCall }): ReactNode {
  return (
    <li className={styles.toolChip} data-status={tool.status}>
      <span>{toolLabel(tool.name)}</span>
      <span className={styles.toolStatus}>{STATUS_TEXT[tool.status]}</span>
    </li>
  );
}

export interface ChatMessageItemProps {
  message: ChatMessage;
  onEditPlan?: () => void;
}

export function ChatMessageItem({ message, onEditPlan }: ChatMessageItemProps): ReactNode {
  if (message.role === 'user') {
    return (
      <li className={styles.userRow}>
        <div className={styles.userBubble}>
          <span className={styles.srOnly}>You: </span>
          {message.text}
        </div>
      </li>
    );
  }

  const waiting =
    message.status === 'streaming' && message.text === '' && message.tools.length === 0;
  return (
    <li className={styles.assistantRow}>
      <span className={styles.srOnly}>Claude: </span>
      {message.text ? <SafeMarkdown text={message.text} /> : null}
      {waiting ? <p className={styles.thinking}>Thinking…</p> : null}
      {message.tools.length > 0 ? (
        <ul className={styles.tools} aria-label="Tools used">
          {message.tools.map((tool) => (
            <ToolChip key={tool.toolUseId} tool={tool} />
          ))}
        </ul>
      ) : null}
      {message.planIds.map((planId) => (
        <PlanCard key={planId} planId={planId} onEdit={onEditPlan} />
      ))}
      {message.error ? <p className={styles.messageError}>{message.error.message}</p> : null}
    </li>
  );
}
