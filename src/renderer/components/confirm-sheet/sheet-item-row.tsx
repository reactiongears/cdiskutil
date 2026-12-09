import { useId, type ReactNode } from 'react';
import { parseItemId, type PlanItem } from '@shared/contracts';
import { displayArgvLines } from '@lib/format/display-argv';
import { formatBytes } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import { cx } from '../cx';
import { typedMatches } from './review-model';
import styles from './confirm-sheet.module.css';

const FALLBACK_OVERRIDE_LABEL = 'I understand this cannot be undone';
const FALLBACK_TYPED_LABEL = 'Type its name to confirm';
const BLOCKED_FALLBACK = 'It cannot be removed.';

function controlLabel(item: PlanItem, kind: 'override' | 'typed_confirm'): string | undefined {
  return item.requiredControls.find((control) => control.kind === kind)?.label;
}

/** The path for a worktree, the Docker id for a Docker item. */
function locationOf(item: PlanItem): string {
  if (item.path !== '') return item.path;
  const parsed = parseItemId(item.itemId);
  return parsed?.kind === 'docker' ? parsed.id : item.itemId;
}

export interface SheetItemRowProps {
  item: PlanItem;
  included: boolean;
  overridden: boolean;
  typed: string;
  /** Locks the controls while a confirmation is in flight. */
  disabled: boolean;
  onOverride: (checked: boolean) => void;
  onTyped: (value: string) => void;
}

/** One item in the sheet: what it is, exactly what runs, and the controls that let it in. */
export function SheetItemRow({
  item,
  included,
  overridden,
  typed,
  disabled,
  onOverride,
  onTyped,
}: SheetItemRowProps): ReactNode {
  const typedId = useId();
  const hintId = useId();
  const { evaluation } = item;
  const blocked = !evaluation.removable;
  const isAction = item.kind === 'docker_action';
  const commands = displayArgvLines(item.argv);

  const typedMismatch = typed !== '' && !typedMatches(item, typed);
  const typedHint =
    typed === ''
      ? 'Type the name exactly, including capitals, to include this item.'
      : typedMismatch
        ? 'That does not match. The name is case-sensitive and must match exactly.'
        : 'Matches.';

  return (
    <li className={cx(styles.item, !included && styles.itemExcluded)}>
      <div className={styles.itemTop}>
        <span className={styles.itemName}>
          {item.label}
          {!blocked && !included ? (
            <>
              {' '}
              <span className={styles.tag}>Not included</span>
            </>
          ) : null}
        </span>
        <span className={styles.itemSize}>
          {isAction
            ? formatBytes(item.reclaimableBytes ?? null, { upTo: true })
            : formatBytes(item.sizeBytes)}
        </span>
      </div>
      <div className={styles.itemLocation} title={locationOf(item)}>
        {locationOf(item)}
      </div>
      {isAction ? <div className={styles.itemNote}>reclaimable now</div> : null}

      {blocked ? (
        <p className={styles.excluded}>
          <span className={styles.tag}>Excluded</span>{' '}
          {evaluation.reasons.length > 0
            ? evaluation.reasons.map((reason) => reasonCopy(reason)).join(' ')
            : BLOCKED_FALLBACK}
        </p>
      ) : null}

      {commands.length > 0 ? (
        <ul className={styles.commandList} aria-label={`Commands for ${item.label}`}>
          {commands.map((line, index) => (
            <li key={`${index}:${line}`}>
              <code className={styles.command}>{line}</code>
            </li>
          ))}
        </ul>
      ) : null}

      {item.deletePaths && item.deletePaths.length > 0 ? (
        <div className={styles.deletePaths}>
          <div className={styles.deletePathsTitle}>Folders that will be deleted</div>
          <ul className={styles.commandList} aria-label={`Folders deleted for ${item.label}`}>
            {item.deletePaths.map((path) => (
              <li key={path}>
                <code className={styles.command}>{path}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!blocked && evaluation.needsOverride ? (
        <label className={styles.control}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={overridden}
            disabled={disabled}
            onChange={(event) => {
              onOverride(event.target.checked);
            }}
          />
          <span>{controlLabel(item, 'override') ?? FALLBACK_OVERRIDE_LABEL}</span>
        </label>
      ) : null}

      {!blocked && evaluation.needsTypedConfirm ? (
        <div className={styles.typed}>
          <label htmlFor={typedId} className={styles.typedLabel}>
            {controlLabel(item, 'typed_confirm') ?? FALLBACK_TYPED_LABEL}
          </label>
          <input
            id={typedId}
            type="text"
            className={styles.typedInput}
            value={typed}
            disabled={disabled}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={typedMismatch}
            aria-describedby={hintId}
            onChange={(event) => {
              onTyped(event.target.value);
            }}
          />
          <p id={hintId} className={cx(styles.typedHint, typedMismatch && styles.typedHintInvalid)}>
            {typedHint}
          </p>
        </div>
      ) : null}
    </li>
  );
}
