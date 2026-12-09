import type { ReactNode } from 'react';
import { useUiStore } from '../../state/ui-store';
import { ConfirmSheet } from './confirm-sheet';

// Mounted once at the app root so the sheet can open over any screen (uiStore.sheet drives it).
export function ConfirmSheetHost(): ReactNode {
  const sheet = useUiStore((state) => state.sheet);
  return sheet ? <ConfirmSheet sheet={sheet} /> : null;
}
