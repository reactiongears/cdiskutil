import { useState, useSyncExternalStore, type ReactNode } from 'react';
import layout from '../../styles/layout.module.css';
import { cx } from '../cx';
import { ChatPanel } from './chat-panel';

/** The chat column collapses below 1100 px of window width (spec 3.1). */
export const CHAT_COLLAPSE_QUERY = '(max-width: 1099.98px)';

function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const query = window.matchMedia(CHAT_COLLAPSE_QUERY);
  query.addEventListener('change', onChange);
  return () => {
    query.removeEventListener('change', onChange);
  };
}

function getSnapshot(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(CHAT_COLLAPSE_QUERY).matches;
}

/**
 * Docks the chat beside the router. It lives above the router, so navigating never remounts it;
 * when collapsed it stays mounted (hidden) so an in-flight conversation is not lost either.
 */
export function ChatDock(): ReactNode {
  const collapsed = useSyncExternalStore(subscribe, getSnapshot);
  const [open, setOpen] = useState(false);
  const shown = !collapsed || open;

  return (
    <>
      {collapsed ? (
        <button
          type="button"
          className={cx(layout.dockToggle, open && layout.dockToggleOpen)}
          aria-expanded={open}
          aria-controls="chat-dock"
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          {open ? 'Hide chat' : 'Ask Claude'}
        </button>
      ) : null}
      <aside
        id="chat-dock"
        aria-label="Ask Claude"
        className={cx(layout.dock, collapsed && layout.dockCollapsed)}
        hidden={!shown}
      >
        <ChatPanel />
      </aside>
    </>
  );
}
