import type { ReactNode } from 'react';
import type { ToolStatus, ToolsStatus } from '@shared/contracts';
import styles from './settings.module.css';

/** Squash detection needs `git merge-tree --write-tree`, added in git 2.38. */
const MIN_GIT_VERSION = [2, 38] as const;

/** True when a "major.minor[.patch...]" version string is older than the squash-detection minimum. */
export function isGitTooOld(version: string | null): boolean {
  if (version === null) return false;
  const match = /(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const [minMajor, minMinor] = MIN_GIT_VERSION;
  return major < minMajor || (major === minMajor && minor < minMinor);
}

const TOOLS: readonly { key: keyof ToolsStatus; name: string }[] = [
  { key: 'git', name: 'git' },
  { key: 'docker', name: 'docker' },
  { key: 'claude', name: 'claude' },
];

function notesFor(key: keyof ToolsStatus, tool: ToolStatus): string[] {
  if (!tool.found) return [];
  const notes: string[] = [];
  if (key === 'git' && isGitTooOld(tool.version)) {
    notes.push('git is older than 2.38, so squash-merge detection is off.');
  }
  if (key === 'claude' && !tool.compatible) {
    notes.push(
      'This claude version is older than the Claude Agent SDK supports. Update Claude Code to use summaries and chat.',
    );
  }
  return notes;
}

export function ToolsStatusList({ status }: { status: ToolsStatus }): ReactNode {
  return (
    <ul className={styles.tools}>
      {TOOLS.map(({ key, name }) => {
        const tool = status[key];
        return (
          <li key={key} className={styles.tool} data-testid={`tool-${key}`}>
            <span className={styles.toolName}>{name}</span>
            {tool.found ? (
              <>
                <span className={styles.toolVersion}>{tool.version ?? 'unknown version'}</span>
                <span className={styles.toolPath}>{tool.path}</span>
              </>
            ) : (
              <span className={styles.toolMissing}>Not found</span>
            )}
            {notesFor(key, tool).map((note) => (
              <p key={note} className={styles.toolNote}>
                {note}
              </p>
            ))}
          </li>
        );
      })}
    </ul>
  );
}
