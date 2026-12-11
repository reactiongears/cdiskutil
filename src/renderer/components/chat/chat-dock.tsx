import { useState, useSyncExternalStore, type ReactNode } from 'react';
import layout from '../../styles/layout.module.css';
import { cx } from '../cx';
import { ChatPanel } from './chat-panel';

/** The chat column collapses below 1100 px of window width (spec 3.1). */
export const CHAT_COLLAPSE_QUERY = '(max-width: 1099.98px)';

/** Remembers, per viewer, that the chat was collapsed on a wide window. */
export const CHAT_COLLAPSED_KEY = 'cdu.chat-collapsed';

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

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(CHAT_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(CHAT_COLLAPSED_KEY, '1');
    else window.localStorage.removeItem(CHAT_COLLAPSED_KEY);
  } catch {
    // Storage is a convenience; the chat still collapses for this session without it.
  }
}

function ClaudeMark(): ReactNode {
  return (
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
  );
}

/**
 * Docks the chat beside the router. It lives above the router, so navigating never remounts it;
 * when collapsed it stays mounted (hidden) so an in-flight conversation is not lost either.
 *
 * Wide windows: the panel docks as a column and can be collapsed to a slim rail (remembered).
 * Narrow windows: the panel floats over the content behind an "Ask Claude" toggle.
 */
export function ChatDock(): ReactNode {
  const narrow = useSyncExternalStore(subscribe, getSnapshot);
  const [open, setOpen] = useState(false);
  const [wideCollapsed, setWideCollapsed] = useState(readCollapsed);
  const shown = narrow ? open : !wideCollapsed;

  const collapse = (): void => {
    if (narrow) {
      setOpen(false);
    } else {
      setWideCollapsed(true);
      writeCollapsed(true);
    }
  };

  const expand = (): void => {
    setWideCollapsed(false);
    writeCollapsed(false);
  };

  return (
    <>
      {narrow ? (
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
      {!narrow && wideCollapsed ? (
        <button
          type="button"
          className={layout.dockRail}
          aria-expanded={false}
          aria-controls="chat-dock"
          aria-label="Ask Claude"
          title="Show chat"
          onClick={expand}
        >
          <ClaudeMark />
          <span className={layout.dockRailLabel} aria-hidden="true">
            Ask Claude
          </span>
        </button>
      ) : null}
      <aside
        id="chat-dock"
        aria-label="Ask Claude"
        className={cx(layout.dock, narrow && layout.dockCollapsed)}
        hidden={!shown}
      >
        <ChatPanel onCollapse={collapse} />
      </aside>
    </>
  );
}
