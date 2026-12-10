import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  AgentHostMessageSchema,
  AgentHostRequestSchema,
  AppErrorSchema,
  AuthStatusSchema,
  ChatEventSchema,
  ChatSendArgsSchema,
  CleanupPlanSchema,
  CleanupProgressSchema,
  CleanupRunResultSchema,
  DEFAULT_SETTINGS,
  DELETE_DISCLAIMER,
  DockerInfoSchema,
  DockerItemSchema,
  DockerMetaSchema,
  ERROR_CODES,
  ExecResultSchema,
  FreshStatusSchema,
  IPC_EVENTS,
  IPC_INVOKE,
  ItemIdSchema,
  PlanItemSchema,
  ReasonCodeSchema,
  SafetyEvaluationSchema,
  ScanProgressSchema,
  ScanResultSchema,
  ScannerMessageSchema,
  ScannerRequestSchema,
  SettingsSchema,
  SettingsViewSchema,
  SizeNodeSchema,
  ToolsStatusSchema,
  WorktreeFlagsSchema,
  WorktreeItemSchema,
  ipcResultSchema,
  makeDockerId,
  makeWorktreeId,
  parseItemId,
  resolveAction,
  type CduApi,
} from '..';

const hex = 'a'.repeat(12);
const wtId = 'wt:/Users/me/dev/repo/.claude/worktrees/feat';

const safety = {
  removable: true,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Safe',
  tile: 'merged',
  reasons: ['merged'],
};

const flags = {
  primary: false,
  merged: true,
  dirty: false,
  unpushed: 0,
  detached: false,
  locked: false,
  prunable: false,
  missing: false,
  stale: false,
};

const worktree = {
  itemId: wtId,
  path: '/Users/me/dev/repo/.claude/worktrees/feat',
  repo: 'repo',
  branch: 'feat',
  headSha: 'abc123',
  flags,
  dirtyFileCount: 0,
  operationInProgress: null,
  lastTouched: 1_700_000_000_000,
  lastTouchedSource: 'head_commit',
  sizeBytes: 1024,
  breakdown: [{ path: 'node_modules', sizeBytes: 900 }],
  buildDirs: [{ name: 'node_modules', path: 'node_modules', sizeBytes: 900 }],
  safety,
  ahead: null,
  behind: null,
};

const dockerItem = {
  itemId: `dk:image:${hex}`,
  dockerKind: 'image',
  dockerId: hex,
  name: 'postgres:16',
  sizeBytes: 500,
  inUse: 'unknown',
  createdAt: '2026-01-01T00:00:00Z',
  meta: { repoTags: ['postgres:16'], refCount: 0 },
  safety,
};

const dockerInfo = {
  state: 'ok',
  contextName: 'desktop-linux',
  daemonId: 'abc',
  vmDiskBytes: null,
};

const scanResult = {
  final: true,
  scannedAt: 1_700_000_000_000,
  worktrees: [worktree],
  dockerItems: [dockerItem],
  docker: dockerInfo,
  deniedPaths: [],
};

const planItem = {
  itemId: wtId,
  kind: 'worktree',
  label: 'Remove worktree feat',
  path: '/Users/me/dev/repo/.claude/worktrees/feat',
  sizeBytes: 1024,
  evaluation: { ...safety, needsOverride: true, reasons: ['dirty'] },
  argv: [['git', 'worktree', 'remove', '--', '/Users/me/dev/repo/.claude/worktrees/feat']],
  fingerprint: 'fp',
  requiredControls: [{ kind: 'override', label: 'Discards 3 uncommitted files' }],
};

const plan = {
  planId: 'p1',
  planHash: 'h1',
  items: [planItem],
  expiresAt: 1_700_000_900_000,
  stale: false,
};

const progressEvent = { phase: 'git', repos: 1, worktrees: 2, bytes: 0, currentPath: null };
const cleanupProgress = { runId: 'r1', itemId: wtId, state: 'running' };
const runResult = {
  runId: 'r1',
  results: [{ itemId: wtId, status: 'removed', measuredFreedBytes: 10 }],
  worktreeFreedBytes: 10,
  dockerReclaimedBytes: 0,
};

/** One valid fixture and a mutation that adds an unknown key, per strict object schema. */
const strictCases: Array<[string, z.ZodType, unknown]> = [
  ['WorktreeFlags', WorktreeFlagsSchema, flags],
  ['WorktreeItem', WorktreeItemSchema, worktree],
  ['DockerMeta', DockerMetaSchema, { refCount: 1 }],
  ['DockerItem', DockerItemSchema, dockerItem],
  ['DockerInfo', DockerInfoSchema, dockerInfo],
  [
    'SizeNode',
    SizeNodeSchema,
    { name: 'a', sizeBytes: 1, children: [{ name: 'b', sizeBytes: 1 }] },
  ],
  ['ScanResult', ScanResultSchema, scanResult],
  ['ScanProgress', ScanProgressSchema, progressEvent],
  ['SafetyEvaluation', SafetyEvaluationSchema, safety],
  [
    'FreshStatus',
    FreshStatusSchema,
    {
      kind: 'worktree',
      ...flags,
      operationInProgress: false,
      volumeMounted: true,
    },
  ],
  ['PlanItem', PlanItemSchema, planItem],
  ['CleanupPlan', CleanupPlanSchema, plan],
  ['ExecResult', ExecResultSchema, { itemId: wtId, status: 'failed', reason: 'command_failed' }],
  ['CleanupProgress', CleanupProgressSchema, cleanupProgress],
  ['CleanupRunResult', CleanupRunResultSchema, runResult],
  ['ChatEvent', ChatEventSchema, { type: 'done', messageId: 'm1' }],
  ['Settings', SettingsSchema, DEFAULT_SETTINGS],
  ['SettingsView', SettingsViewSchema, { ...DEFAULT_SETTINGS, suggestedRoots: ['/Users/me/dev'] }],
  ['AppError', AppErrorSchema, { code: 'INTERNAL', message: 'boom' }],
  ['AuthStatus', AuthStatusSchema, { state: 'signed_in' }],
  [
    'ToolsStatus',
    ToolsStatusSchema,
    {
      git: { found: true, path: '/usr/bin/git', version: '2.45.0', compatible: true },
      docker: { found: false, path: null, version: null, compatible: false },
      claude: { found: true, path: '/usr/local/bin/claude', version: '1.0.0', compatible: true },
    },
  ],
  ['ScannerRequest', ScannerRequestSchema, { type: 'cancel', requestId: 'r' }],
  ['ScannerMessage', ScannerMessageSchema, { type: 'ready' }],
  ['AgentHostRequest', AgentHostRequestSchema, { type: 'ping', nonce: 'n' }],
  ['AgentHostMessage', AgentHostMessageSchema, { type: 'ready' }],
];

describe('strict schemas', () => {
  it.each(strictCases)('%s accepts a valid fixture', (_name, schema, fixture) => {
    expect(schema.safeParse(fixture).success).toBe(true);
  });

  it.each(strictCases)('%s rejects an extra key', (_name, schema, fixture) => {
    const withExtra = { ...(fixture as object), extraKey: 1 };
    expect(schema.safeParse(withExtra).success).toBe(false);
  });

  it('rejects an extra key on nested objects', () => {
    const nested = { ...worktree, flags: { ...flags, extra: true } };
    expect(WorktreeItemSchema.safeParse(nested).success).toBe(false);
    const deepSize = { name: 'a', sizeBytes: 1, children: [{ name: 'b', sizeBytes: 1, x: 1 }] };
    expect(SizeNodeSchema.safeParse(deepSize).success).toBe(false);
  });
});

describe('ItemId helpers', () => {
  it('round-trips worktree ids', () => {
    const id = makeWorktreeId('/Users/me/dev/repo');
    expect(id).toBe('wt:/Users/me/dev/repo');
    expect(parseItemId(id)).toEqual({ kind: 'worktree', path: '/Users/me/dev/repo' });
  });

  it('round-trips docker ids for every kind', () => {
    for (const [kind, id] of [
      ['image', hex],
      ['container', 'b'.repeat(64)],
      ['volume', 'pgdata_1'],
      ['action', 'builder-prune'],
    ] as const) {
      const made = makeDockerId(kind, id);
      expect(parseItemId(made)).toEqual({ kind: 'docker', dockerKind: kind, id });
      expect(ItemIdSchema.safeParse(made).success).toBe(true);
    }
  });

  it.each([
    ['missing prefix', '/Users/me/dev'],
    ['empty', ''],
    ['relative wt path', 'wt:relative/path'],
    ['unknown docker kind', `dk:network:${hex}`],
    ['docker without id', 'dk:image'],
    ['short image id', 'dk:image:abc'],
    ['uppercase image id', `dk:image:${'A'.repeat(12)}`],
    ['volume starting with dash', 'dk:volume:-rf'],
    ['unknown action', 'dk:action:system-prune'],
    ['over 4096 chars', `wt:/${'a'.repeat(4096)}`],
  ])('parse rejects %s', (_name, value) => {
    expect(parseItemId(value)).toBeNull();
    expect(ItemIdSchema.safeParse(value).success).toBe(false);
  });

  it('accepts a 4096 char id and make throws on invalid input', () => {
    expect(parseItemId(`wt:/${'a'.repeat(4092)}`)).not.toBeNull();
    expect(() => makeWorktreeId('relative')).toThrow();
    expect(() => makeDockerId('image', 'nothex')).toThrow();
  });
});

describe('DockerMeta allowlist', () => {
  it.each(['Env', 'Labels', 'Source', 'Config', 'mounts'])('rejects %s', (key) => {
    expect(DockerMetaSchema.safeParse({ [key]: ['x'] }).success).toBe(false);
  });

  it('rejects mount sources nested in an item', () => {
    const bad = { ...dockerItem, meta: { mountDestinations: ['/data/db'], Source: '/Users/me' } };
    expect(DockerItemSchema.safeParse(bad).success).toBe(false);
  });
});

describe('limits', () => {
  it('caps stderrSummary at 500 chars', () => {
    const ok = { itemId: wtId, status: 'failed', stderrSummary: 'x'.repeat(500) };
    const bad = { itemId: wtId, status: 'failed', stderrSummary: 'x'.repeat(501) };
    expect(ExecResultSchema.safeParse(ok).success).toBe(true);
    expect(ExecResultSchema.safeParse(bad).success).toBe(false);
  });

  it('caps chat text at 4000 chars', () => {
    expect(ChatSendArgsSchema.safeParse({ text: 'x'.repeat(4000) }).success).toBe(true);
    expect(ChatSendArgsSchema.safeParse({ text: 'x'.repeat(4001) }).success).toBe(false);
    expect(IPC_INVOKE['chat:send'].args.safeParse({ text: 'x'.repeat(4001) }).success).toBe(false);
  });
});

describe('scan contracts', () => {
  it('accepts ScanProgress phase failed with an error code and rejects it without one', () => {
    expect(
      ScanProgressSchema.safeParse({ ...progressEvent, phase: 'failed', error: 'TIMEOUT' }).success,
    ).toBe(true);
    expect(ScanProgressSchema.safeParse({ ...progressEvent, phase: 'failed' }).success).toBe(false);
    expect(
      ScanProgressSchema.safeParse({ ...progressEvent, phase: 'failed', error: 'NOPE' }).success,
    ).toBe(false);
  });

  it('carries done and total as optional counts for the current phase', () => {
    // An event without them stays valid, so discover, docker and older senders keep parsing.
    expect(ScanProgressSchema.safeParse(progressEvent).success).toBe(true);
    const counted = { ...progressEvent, done: 2, total: 5 };
    expect(ScanProgressSchema.safeParse(counted).success).toBe(true);
    expect(ScanProgressSchema.safeParse({ ...progressEvent, done: 0, total: 0 }).success).toBe(
      true,
    );
    expect(IPC_EVENTS['scan:progress'].safeParse(counted).success).toBe(true);
    expect(
      IPC_INVOKE['scan:current'].result.safeParse({
        running: true,
        progress: counted,
        result: null,
      }).success,
    ).toBe(true);

    for (const bad of [{ done: -1 }, { total: -1 }, { done: 1.5 }, { total: 2.5 }, { done: '2' }]) {
      expect(ScanProgressSchema.safeParse({ ...progressEvent, ...bad }).success).toBe(false);
    }
    expect(ScanProgressSchema.safeParse({ ...counted, pending: 3 }).success).toBe(false);
  });

  it('accepts scan:result {final:true, error}', () => {
    const failed = {
      ...scanResult,
      final: true,
      error: { code: 'DOCKER_UNAVAILABLE', message: 'down' },
    };
    expect(IPC_EVENTS['scan:result'].safeParse(failed).success).toBe(true);
  });

  it('accepts unpushed unknown and ahead/behind numbers', () => {
    const w = { ...worktree, flags: { ...flags, unpushed: 'unknown' }, ahead: 2, behind: 5 };
    expect(WorktreeItemSchema.safeParse(w).success).toBe(true);
    expect(WorktreeItemSchema.safeParse({ ...worktree, ahead: undefined }).success).toBe(false);
  });

  it('allows inUse true, false and unknown only', () => {
    for (const inUse of [true, false, 'unknown']) {
      expect(DockerItemSchema.safeParse({ ...dockerItem, inUse }).success).toBe(true);
    }
    expect(DockerItemSchema.safeParse({ ...dockerItem, inUse: 'maybe' }).success).toBe(false);
  });
});

describe('errors', () => {
  it('has the required codes and no stack on AppError', () => {
    for (const code of [
      'VALIDATION_FAILED',
      'UNAUTHORIZED_SENDER',
      'NOT_FOUND',
      'PLAN_EXPIRED',
      'PLAN_STALE',
      'PLAN_HASH_MISMATCH',
      'TOKEN_INVALID',
      'TYPED_CONFIRM_MISMATCH',
      'ACTION_NOT_APPLICABLE',
      'BUSY',
      'TOOL_MISSING',
      'DOCKER_UNAVAILABLE',
      'AUTH_REQUIRED',
      'AGENT_UNAVAILABLE',
      'TIMEOUT',
      'CANCELLED',
      'INTERNAL',
    ]) {
      expect(ERROR_CODES).toContain(code);
    }
    expect(Object.keys(AppErrorSchema.shape)).not.toContain('stack');
    expect(AppErrorSchema.safeParse({ code: 'INTERNAL', message: 'x', stack: 's' }).success).toBe(
      false,
    );
  });
});

describe('plan contracts', () => {
  it('resolves actions per item kind', () => {
    expect(resolveAction('remove', 'docker_volume')).toBe('remove');
    expect(resolveAction('remove', 'worktree')).toBe('remove');
    expect(resolveAction('remove_with_branch', 'worktree')).toBe('remove_with_branch');
    expect(resolveAction('remove_with_branch', 'docker_image')).toBe('remove');
    expect(resolveAction('clear_build_dirs', 'worktree')).toBe('clear_build_dirs');
    expect(resolveAction('clear_build_dirs', 'docker_container')).toBeNull();
    expect(resolveAction('clear_build_dirs', 'docker_action')).toBeNull();
  });

  it('accepts clear_build_dirs deletePaths and dk:action reclaimableBytes', () => {
    const clear = { ...planItem, deletePaths: ['/Users/me/dev/repo/node_modules'] };
    expect(PlanItemSchema.safeParse(clear).success).toBe(true);
    const action = {
      ...planItem,
      itemId: 'dk:action:builder-prune',
      kind: 'docker_action',
      reclaimableBytes: 5,
      expectedTypedName: 'builder-prune',
    };
    expect(PlanItemSchema.safeParse(action).success).toBe(true);
  });

  it('knows every reason code used by the evaluation fixtures', () => {
    expect(ReasonCodeSchema.safeParse('dirty').success).toBe(true);
    expect(ReasonCodeSchema.safeParse('nonsense').success).toBe(false);
  });
});

describe('chat events', () => {
  it('accepts each event type', () => {
    const events = [
      { type: 'message_start', messageId: 'm' },
      { type: 'text_delta', messageId: 'm', text: 'hi' },
      { type: 'tool_use', messageId: 'm', toolUseId: 't', name: 'list_items' },
      { type: 'tool_result', messageId: 'm', toolUseId: 't', ok: true },
      { type: 'plan', messageId: 'm', planId: 'p1' },
      { type: 'error', messageId: 'm', error: { code: 'AGENT_UNAVAILABLE', message: 'x' } },
      { type: 'done', messageId: 'm' },
    ];
    for (const e of events) expect(ChatEventSchema.safeParse(e).success).toBe(true);
    expect(
      ChatEventSchema.safeParse({ type: 'plan', messageId: 'm', planId: 'p', items: [] }).success,
    ).toBe(false);
    expect(ChatEventSchema.safeParse({ type: 'done' }).success).toBe(false);
  });
});

describe('settings', () => {
  it('defaults match the spec', () => {
    expect(DEFAULT_SETTINGS.staleDays).toBe(14);
    expect(DEFAULT_SETTINGS.summaryAutoGenerate).toBe(true);
    expect(DEFAULT_SETTINGS.firstRunCompleted).toBe(false);
    expect(DEFAULT_SETTINGS.disclaimerAccepted).toBe(false);
  });

  it('settings:set accepts a partial patch', () => {
    expect(IPC_INVOKE['settings:set'].args.safeParse({ staleDays: 30 }).success).toBe(true);
    expect(IPC_INVOKE['settings:set'].args.safeParse({ staleDays: 0 }).success).toBe(false);
    expect(IPC_INVOKE['settings:set'].args.safeParse({ unknown: 1 }).success).toBe(false);
  });

  it('settings:set takes the disclaimer acceptance as a boolean only', () => {
    const args = IPC_INVOKE['settings:set'].args;
    expect(args.safeParse({ disclaimerAccepted: true }).success).toBe(true);
    expect(args.safeParse({ disclaimerAccepted: 'yes' }).success).toBe(false);
  });

  it('SettingsSchema is strict: a settings object without disclaimerAccepted is rejected', () => {
    // Why settings-service reads stored settings over DEFAULT_SETTINGS (see its migration test).
    const legacy: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    delete legacy['disclaimerAccepted'];
    expect(SettingsSchema.safeParse(legacy).success).toBe(false);
    expect(SettingsSchema.safeParse({ ...legacy, disclaimerAccepted: false }).success).toBe(true);
  });
});

describe('delete disclaimer', () => {
  it('is exactly the wording the product requires', () => {
    expect(DELETE_DISCLAIMER).toBe(
      'This application deletes items forever and they cannot be recovered. Use at your own risk and be mindful of what you agree to have it delete.',
    );
  });
});

describe('ipc map', () => {
  const invoke = Object.keys(IPC_INVOKE);

  it('maps every invoke channel to args and result schemas, including the six added ones', () => {
    for (const channel of [
      'scan:start',
      'scan:cancel',
      'worktree:details',
      'docker:details',
      'summary:get',
      'summary:regenerate',
      'settings:get',
      'settings:set',
      'auth:status',
      'tools:status',
      'plan:create',
      'plan:get',
      'plan:confirm',
      'cleanup:execute',
      'chat:send',
      'chat:abort',
      'scan:current',
      'cleanup:current',
      'cleanup:cancel',
      'dialog:pickDirectory',
      'shell:openExternal',
      'system:openPrivacySettings',
      'system:quit',
    ]) {
      expect(invoke).toContain(channel);
    }
    for (const entry of Object.values(IPC_INVOKE)) {
      expect(entry.args).toBeDefined();
      expect(entry.result).toBeDefined();
    }
  });

  it('maps every event channel to a payload schema', () => {
    expect(Object.keys(IPC_EVENTS).sort()).toEqual([
      'chat:event',
      'cleanup:progress',
      'cleanup:result',
      'scan:progress',
      'scan:result',
    ]);
    expect(IPC_EVENTS['scan:progress'].safeParse(progressEvent).success).toBe(true);
    expect(IPC_EVENTS['cleanup:progress'].safeParse(cleanupProgress).success).toBe(true);
    expect(IPC_EVENTS['cleanup:result'].safeParse(runResult).success).toBe(true);
  });

  it('validates representative args and results', () => {
    expect(IPC_INVOKE['scan:start'].args.safeParse({ force: true }).success).toBe(true);
    expect(IPC_INVOKE['scan:start'].args.safeParse({}).success).toBe(false);
    expect(IPC_INVOKE['scan:start'].result.safeParse({ status: 'already_running' }).success).toBe(
      true,
    );
    expect(IPC_INVOKE['scan:cancel'].args.safeParse(undefined).success).toBe(true);
    expect(IPC_INVOKE['worktree:details'].args.safeParse('not-an-id').success).toBe(false);
    expect(
      IPC_INVOKE['plan:create'].args.safeParse({ itemIds: [wtId], action: 'remove' }).success,
    ).toBe(true);
    expect(
      IPC_INVOKE['plan:create'].args.safeParse({ itemIds: [], action: 'remove' }).success,
    ).toBe(false);
    expect(IPC_INVOKE['plan:get'].result.safeParse(plan).success).toBe(true);
    expect(IPC_INVOKE['cleanup:execute'].result.safeParse({ runId: 'r1' }).success).toBe(true);
    expect(IPC_INVOKE['cleanup:current'].result.safeParse(null).success).toBe(true);
    expect(
      IPC_INVOKE['cleanup:current'].result.safeParse({ runId: 'r1', progress: [cleanupProgress] })
        .success,
    ).toBe(true);
    expect(
      IPC_INVOKE['settings:get'].result.safeParse({ ...DEFAULT_SETTINGS, suggestedRoots: [] })
        .success,
    ).toBe(true);
    expect(
      IPC_INVOKE['scan:current'].result.safeParse({ running: false, progress: null, result: null })
        .success,
    ).toBe(true);
  });

  it('system:quit takes no arguments and answers that the quit was requested', () => {
    expect(IPC_INVOKE['system:quit'].args.safeParse(undefined).success).toBe(true);
    expect(IPC_INVOKE['system:quit'].args.safeParse({}).success).toBe(false);
    expect(IPC_INVOKE['system:quit'].result.safeParse({ requested: true }).success).toBe(true);
    expect(IPC_INVOKE['system:quit'].result.safeParse({ requested: false }).success).toBe(false);
    expect(IPC_INVOKE['system:quit'].result.safeParse({}).success).toBe(false);
  });

  it('plan:confirm keys typedConfirms by ItemId', () => {
    const ok = { planId: 'p', planHash: 'h', overrides: [wtId], typedConfirms: { [wtId]: 'feat' } };
    expect(IPC_INVOKE['plan:confirm'].args.safeParse(ok).success).toBe(true);
    const bad = { ...ok, typedConfirms: { 'not-an-id': 'feat' } };
    expect(IPC_INVOKE['plan:confirm'].args.safeParse(bad).success).toBe(false);
  });

  it('summary state covers ready, pending and unavailable', () => {
    const schema = IPC_INVOKE['summary:get'].result;
    expect(
      schema.safeParse({
        state: 'ready',
        oneLine: 'a',
        full: 'b',
        generatedAt: 1,
        fingerprint: 'sha',
        headSha: 'sha',
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ state: 'pending' }).success).toBe(true);
    expect(schema.safeParse({ state: 'unavailable', reason: 'auth_required' }).success).toBe(true);
    expect(schema.safeParse({ state: 'unavailable' }).success).toBe(false);
  });

  it('shell:openExternal only accepts https on allowlisted exact hostnames', () => {
    const schema = IPC_INVOKE['shell:openExternal'].args;
    expect(schema.safeParse({ url: 'https://github.com/org/repo' }).success).toBe(true);
    expect(schema.safeParse({ url: 'http://github.com/' }).success).toBe(false);
    expect(schema.safeParse({ url: 'https://evil.github.com.attacker.io/' }).success).toBe(false);
    expect(schema.safeParse({ url: 'https://user@github.com/' }).success).toBe(false);
    expect(schema.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
    expect(schema.safeParse({ url: 'not a url' }).success).toBe(false);
  });

  it('wraps results in an envelope that carries AppError without a stack', () => {
    const env = ipcResultSchema(IPC_INVOKE['scan:start'].result);
    expect(env.safeParse({ ok: true, value: { status: 'started' } }).success).toBe(true);
    expect(env.safeParse({ ok: false, error: { code: 'BUSY', message: 'busy' } }).success).toBe(
      true,
    );
    expect(
      env.safeParse({ ok: false, error: { code: 'BUSY', message: 'busy', stack: 'x' } }).success,
    ).toBe(false);
  });

  it('derives CduApi from the channel maps', () => {
    // Compile-time: a missing or renamed channel breaks these assignments.
    const api = {} as CduApi;
    const calls: Array<unknown> = [
      api.scanStart,
      api.scanCancel,
      api.worktreeDetails,
      api.shellOpenExternal,
      api.systemOpenPrivacySettings,
      api.dialogPickDirectory,
      api.onScanProgress,
      api.onChatEvent,
      api.onCleanupResult,
    ];
    expect(calls).toHaveLength(9);
  });
});

describe('protocols', () => {
  it('validates scanner messages', () => {
    const request = {
      type: 'scan',
      requestId: 'r',
      devRoots: ['/Users/me/dev'],
      addedPaths: [],
      staleDays: 14,
      gitPath: '/usr/bin/git',
      dockerPath: null,
    };
    expect(ScannerRequestSchema.safeParse(request).success).toBe(true);
    expect(
      ScannerMessageSchema.safeParse({ type: 'progress', requestId: 'r', progress: progressEvent })
        .success,
    ).toBe(true);
    expect(
      ScannerMessageSchema.safeParse({ type: 'result', requestId: 'r', result: scanResult })
        .success,
    ).toBe(true);
    expect(ScannerMessageSchema.safeParse({ type: 'result', requestId: 'r' }).success).toBe(false);
  });

  it('validates agent host messages', () => {
    expect(
      AgentHostRequestSchema.safeParse({ type: 'summarize', requestId: 'r', itemId: wtId }).success,
    ).toBe(true);
    expect(
      AgentHostRequestSchema.safeParse({
        type: 'chat_send',
        requestId: 'r',
        messageId: 'm',
        text: 'x'.repeat(4001),
      }).success,
    ).toBe(false);
    expect(
      AgentHostMessageSchema.safeParse({
        type: 'chat_event',
        event: { type: 'done', messageId: 'm' },
      }).success,
    ).toBe(true);
  });
});
