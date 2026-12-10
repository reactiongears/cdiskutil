import { describe, expect, it } from 'vitest';
import type { ScanPhase, ScanProgress } from '@shared/contracts';
import { MAX_RUNNING_PERCENT, scanPercent, scanPhaseLabel } from '../scan-progress';

function progress(patch: Partial<ScanProgress> = {}): ScanProgress {
  return { phase: 'discover', repos: 0, worktrees: 0, bytes: 0, currentPath: null, ...patch };
}

describe('scanPhaseLabel', () => {
  it.each<[ScanPhase, string]>([
    ['discover', 'Finding repositories'],
    ['git', 'Reading git state'],
    ['size', 'Measuring sizes'],
    ['docker', 'Checking Docker'],
    ['failed', 'Scan failed'],
  ])('labels %s as "%s"', (phase, label) => {
    expect(scanPhaseLabel(phase)).toBe(label);
  });
});

describe('scanPercent', () => {
  it('reads 0 before the first progress event and after a failure', () => {
    expect(scanPercent(null)).toBe(0);
    expect(scanPercent(progress({ phase: 'failed', error: 'INTERNAL', done: 3, total: 4 }))).toBe(
      0,
    );
  });

  it('holds discover and docker at the start of their slices, which have no unit count', () => {
    expect(scanPercent(progress({ phase: 'discover' }))).toBe(0);
    expect(scanPercent(progress({ phase: 'docker', repos: 4, worktrees: 9 }))).toBe(90);
  });

  it('moves through the git slice (5 to 35) by repos read', () => {
    const git = (done: number, total: number): number =>
      scanPercent(progress({ phase: 'git', done, total }));
    expect(git(0, 40)).toBe(5);
    expect(git(20, 40)).toBe(20);
    expect(git(40, 40)).toBe(35);
  });

  it('moves through the size slice (35 to 90) by worktrees measured', () => {
    const size = (done: number, total: number): number =>
      scanPercent(progress({ phase: 'size', done, total }));
    expect(size(0, 40)).toBe(35);
    expect(size(10, 40)).toBe(48); // 35 + 55 * 0.25 = 48.75, rounded down
    expect(size(20, 40)).toBe(62); // 62.5
    expect(size(40, 40)).toBe(90);
  });

  it('rests at the start of a counted slice when there is nothing to count', () => {
    expect(scanPercent(progress({ phase: 'git', done: 0, total: 0 }))).toBe(5);
    expect(scanPercent(progress({ phase: 'size', done: 0, total: 0 }))).toBe(35);
    // A phase that never reports its counts is treated the same way.
    expect(scanPercent(progress({ phase: 'size' }))).toBe(35);
    expect(scanPercent(progress({ phase: 'size', total: 12 }))).toBe(35);
    expect(scanPercent(progress({ phase: 'size', done: 5 }))).toBe(35);
  });

  it('clamps a count past its total to the end of the slice', () => {
    expect(scanPercent(progress({ phase: 'git', done: 9, total: 4 }))).toBe(35);
    expect(scanPercent(progress({ phase: 'size', done: 99, total: 1 }))).toBe(90);
  });

  it('never reaches 100 while the scan is running', () => {
    expect(MAX_RUNNING_PERCENT).toBe(99);
    const phases: ScanPhase[] = ['discover', 'git', 'size', 'docker'];
    for (const phase of phases) {
      for (const [done, total] of [
        [0, 0],
        [1, 1],
        [50, 1],
        [Number.MAX_SAFE_INTEGER, 1],
      ] as const) {
        expect(scanPercent(progress({ phase, done, total }))).toBeLessThan(100);
      }
    }
  });

  it('only ever moves forward over the course of a scan', () => {
    const events: ScanProgress[] = [progress({ phase: 'discover' })];
    for (let done = 0; done <= 7; done += 1) {
      events.push(progress({ phase: 'git', repos: 7, done, total: 7 }));
    }
    for (let done = 0; done <= 23; done += 1) {
      events.push(progress({ phase: 'size', repos: 7, worktrees: 23, done, total: 23 }));
    }
    events.push(progress({ phase: 'docker', repos: 7, worktrees: 23 }));

    const percents = events.map(scanPercent);
    expect(percents[0]).toBe(0);
    expect(percents.at(-1)).toBe(90);
    for (let i = 1; i < percents.length; i += 1) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1] as number);
    }
    for (const percent of percents) expect(Number.isInteger(percent)).toBe(true);
  });
});
