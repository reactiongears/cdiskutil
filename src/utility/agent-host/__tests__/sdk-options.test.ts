import { describe, expect, it } from 'vitest';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { createReadToolsServer, READ_TOOLS_SERVER_NAME } from '../read-tools';
import {
  BUILTIN_TOOL_NAMES,
  buildHardenedOptions,
  createCanUseTool,
  DOCKER_ALLOWED_TOOLS,
  HARDENED_FLAG_SETTINGS,
  SUMMARY_ALLOWED_TOOLS,
  type HardenedOptionsInput,
} from '../sdk-options';
import { simulatedInit } from './fake-cli';

const BASE: Omit<HardenedOptionsInput, 'sessionType'> = {
  claudePath: '/Users/me/.local/bin/claude',
  agentPath: '/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  home: '/Users/me',
  user: 'me',
  cwd: '/Users/me/Library/Application Support/cdiskutil/agent-empty-cwd',
};

const MCP_NAMES = ['mcp__cdu_read__read_file', 'mcp__cdu_read__grep', 'mcp__cdu_read__git_log'];

function summaryOptions(): Options {
  return buildHardenedOptions({
    ...BASE,
    sessionType: 'summary',
    readToolsServer: createReadToolsServer({ root: '/tmp', gitPath: null }),
  });
}

function dockerOptions(): Options {
  return buildHardenedOptions({ ...BASE, sessionType: 'docker_read' });
}

/** The serializable part of the options (functions and the live server instance left out). */
function snapshot(options: Options): Record<string, unknown> {
  const { canUseTool, mcpServers, abortController, systemPrompt, ...rest } = options;
  return {
    ...rest,
    canUseTool: typeof canUseTool,
    abortController: abortController === undefined ? 'unset' : 'set',
    systemPrompt: typeof systemPrompt,
    mcpServers: Object.fromEntries(
      Object.entries(mcpServers ?? {}).map(([k, v]) => [
        k,
        { type: v.type, name: 'name' in v ? v.name : null },
      ]),
    ),
  };
}

describe('buildHardenedOptions', () => {
  it('snapshot: summary session', () => {
    expect(snapshot(summaryOptions())).toEqual({
      cwd: BASE.cwd,
      tools: [],
      allowedTools: MCP_NAMES,
      disallowedTools: [...BUILTIN_TOOL_NAMES],
      mcpServers: { cdu_read: { type: 'sdk', name: 'cdu_read' } },
      strictMcpConfig: true,
      permissionMode: 'default',
      canUseTool: 'function',
      settingSources: [],
      settings: { ...HARDENED_FLAG_SETTINGS },
      plugins: [],
      persistSession: false,
      verbatimPrompts: true,
      includePartialMessages: false,
      env: { PATH: BASE.agentPath, HOME: BASE.home, USER: BASE.user },
      pathToClaudeCodeExecutable: BASE.claudePath,
      systemPrompt: 'string',
      maxTurns: 8,
      abortController: 'unset',
    });
  });

  it('snapshot: Docker-read session', () => {
    expect(snapshot(dockerOptions())).toEqual({
      cwd: BASE.cwd,
      tools: [],
      allowedTools: [],
      disallowedTools: [...BUILTIN_TOOL_NAMES],
      mcpServers: {},
      strictMcpConfig: true,
      permissionMode: 'default',
      canUseTool: 'function',
      settingSources: [],
      settings: { ...HARDENED_FLAG_SETTINGS },
      plugins: [],
      persistSession: false,
      verbatimPrompts: true,
      includePartialMessages: false,
      env: { PATH: BASE.agentPath, HOME: BASE.home, USER: BASE.user },
      pathToClaudeCodeExecutable: BASE.claudePath,
      systemPrompt: 'string',
      maxTurns: 1,
      abortController: 'unset',
    });
  });

  it.each([
    ['summary', summaryOptions],
    ['docker_read', dockerOptions],
  ])(
    '%s: executable unset, env exactly PATH, HOME and USER, absolute claude path',
    (_name, make) => {
      const options = make();
      expect('executable' in options).toBe(false);
      expect(options.executableArgs).toBeUndefined();
      expect(Object.keys(options.env ?? {}).sort()).toEqual(['HOME', 'PATH', 'USER']);
      const envText = JSON.stringify(options.env);
      expect(envText).not.toMatch(/API_KEY|TOKEN|ANTHROPIC|CLAUDE_CODE/i);
      expect(options.pathToClaudeCodeExecutable?.startsWith('/')).toBe(true);
      expect(options.permissionMode).toBe('default');
      expect(options.allowDangerouslySkipPermissions).toBeUndefined();
      expect(options.settingSources).toEqual([]);
    },
  );

  it('blocks every built-in the core list names, and the spec list', () => {
    for (const name of ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'Write', 'Edit', 'MultiEdit']) {
      expect(BUILTIN_TOOL_NAMES).toContain(name);
    }
    for (const name of ['NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'Agent']) {
      expect(BUILTIN_TOOL_NAMES).toContain(name);
    }
    for (const name of [...SUMMARY_ALLOWED_TOOLS, ...DOCKER_ALLOWED_TOOLS]) {
      expect(BUILTIN_TOOL_NAMES).not.toContain(name);
    }
  });

  it('refuses unsafe input', () => {
    expect(() =>
      buildHardenedOptions({ ...BASE, claudePath: 'claude', sessionType: 'docker_read' }),
    ).toThrow(/absolute/);
    expect(() =>
      buildHardenedOptions({ ...BASE, agentPath: 'bin:/usr/bin', sessionType: 'docker_read' }),
    ).toThrow(/agentPath/);
    expect(() => buildHardenedOptions({ ...BASE, sessionType: 'summary' })).toThrow(/read tools/);
    expect(() =>
      buildHardenedOptions({
        ...BASE,
        user: 'me\nANTHROPIC_API_KEY=x',
        sessionType: 'docker_read',
      }),
    ).toThrow(/login name/);
    expect(() =>
      buildHardenedOptions({
        ...BASE,
        sessionType: 'docker_read',
        readToolsServer: createReadToolsServer({ root: '/tmp', gitPath: null }),
      }),
    ).toThrow(/no MCP server/);
  });
});

describe('init tool list with a mocked SDK', () => {
  it('summary: exactly the three mcp__ read tools, no built-in', async () => {
    const init = (await simulatedInit(summaryOptions())) as { tools: string[] };
    expect([...init.tools].sort()).toEqual([...MCP_NAMES].sort());
    for (const t of init.tools) expect(BUILTIN_TOOL_NAMES).not.toContain(t);
  });

  it('Docker-read: empty tool list and no MCP server', async () => {
    const init = (await simulatedInit(dockerOptions())) as {
      tools: string[];
      mcp_servers: unknown[];
    };
    expect(init.tools).toEqual([]);
    expect(init.mcp_servers).toEqual([]);
  });

  it('the simulated CLI does expose built-ins without the lock (sanity check of the double)', async () => {
    const init = (await simulatedInit({
      ...dockerOptions(),
      tools: undefined,
      disallowedTools: [],
    })) as {
      tools: string[];
    };
    expect(init.tools).toContain('Bash');
  });
});

describe('canUseTool', () => {
  const opts = { signal: new AbortController().signal, toolUseID: 'tu1', requestId: 'rq1' };
  const summary = createCanUseTool(SUMMARY_ALLOWED_TOOLS, READ_TOOLS_SERVER_NAME);
  const docker = createCanUseTool(DOCKER_ALLOWED_TOOLS, null);

  it.each(['Bash', 'Write', 'Read', 'Edit', 'WebFetch', 'mcp__evil__run', 'totally_unknown', ''])(
    'denies %s',
    async (name) => {
      expect((await summary(name, {}, opts))?.behavior).toBe('deny');
      expect((await docker(name, {}, opts))?.behavior).toBe('deny');
    },
  );

  it('allows only allowlisted names', async () => {
    for (const name of SUMMARY_ALLOWED_TOOLS) {
      const r = await summary(
        name,
        { path: 'README.md' },
        {
          ...opts,
          mcpServer: { name: READ_TOOLS_SERVER_NAME, source: 'sdk' },
        },
      );
      expect(r).toMatchObject({ behavior: 'allow', updatedInput: { path: 'README.md' } });
      expect((await docker(name, {}, opts))?.behavior).toBe('deny');
    }
  });

  it('denies an allowlisted name served by a configured (non-sdk) server', async () => {
    const r = await summary(
      SUMMARY_ALLOWED_TOOLS[0] as string,
      {},
      {
        ...opts,
        mcpServer: { name: READ_TOOLS_SERVER_NAME, source: 'project' },
      },
    );
    expect(r?.behavior).toBe('deny');
  });
});
