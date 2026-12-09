import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from 'react';

/** Marks the control focus returns to when the opener is gone (the queue's Review button). */
export const RETURN_FOCUS_ATTRIBUTE = 'data-return-focus';
export const RETURN_FOCUS_REVIEW = 'review';

const FOCUSABLE =
  'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      !element.hasAttribute('disabled') &&
      !element.hasAttribute('hidden') &&
      element.closest('[hidden]') === null &&
      !(element instanceof HTMLInputElement && element.type === 'hidden'),
  );
}

function tryFocus(element: HTMLElement | null | undefined): boolean {
  if (!element || !element.isConnected) return false;
  element.focus();
  return document.activeElement === element;
}

/** The main heading is not focusable by default; give it a programmatic-only tab stop. */
function focusHeading(): boolean {
  const heading = document.querySelector<HTMLElement>('#screen-title, main h1');
  if (!heading) return false;
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  return tryFocus(heading);
}

/**
 * Where focus goes when the sheet closes: the element that opened it, else the queue's Review
 * button, else the main heading.
 */
function restoreFocus(opener: HTMLElement | null): void {
  if (opener && opener !== document.body && tryFocus(opener)) return;
  const review = document.querySelector<HTMLElement>(
    `[${RETURN_FOCUS_ATTRIBUTE}="${RETURN_FOCUS_REVIEW}"]`,
  );
  if (tryFocus(review)) return;
  focusHeading();
}

export interface DialogFocusOptions {
  dialogRef: RefObject<HTMLDialogElement | null>;
  /** Receives focus when the dialog opens (Cancel). */
  initialFocusRef: RefObject<HTMLElement | null>;
  /** False while a run is executing: Esc and the native cancel request are ignored. */
  canClose: boolean;
  onClose: () => void;
}

export interface DialogFocusHandlers {
  onKeyDown: (event: KeyboardEvent<HTMLDialogElement>) => void;
  onCancel: (event: SyntheticEvent<HTMLDialogElement>) => void;
}

/**
 * Modal behaviour for a native dialog opened with showModal(): explicit initial focus, an
 * explicit Tab / Shift+Tab trap (not left to the browser), Esc handling, and focus restored on
 * close. Spread the returned handlers onto the dialog element.
 */
export function useDialogFocus({
  dialogRef,
  initialFocusRef,
  canClose,
  onClose,
}: DialogFocusOptions): DialogFocusHandlers {
  const openerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    if (!dialog.open) dialog.showModal();
    initialFocusRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [dialogRef, initialFocusRef]);

  // Passive cleanups run after the DOM update, so an opener the same render removed is seen as gone.
  useEffect(
    () => () => {
      restoreFocus(openerRef.current);
    },
    [],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (canClose) onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = event.currentTarget;
    const focusable = focusableWithin(dialog);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      event.preventDefault();
      return;
    }
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && dialog.contains(active);
    if (event.shiftKey) {
      if (!inside || active === first || active === dialog) {
        event.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // The browser's own Esc handling would close the dialog without telling React.
  const onCancel = (event: SyntheticEvent<HTMLDialogElement>): void => {
    event.preventDefault();
    if (canClose) onClose();
  };

  return { onKeyDown, onCancel };
}
