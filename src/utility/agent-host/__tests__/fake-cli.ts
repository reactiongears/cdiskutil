// Test double for the Agent SDK's query(): a simulated Claude Code CLI that derives the init
// message's tool list from the options the way the CLI does (built-ins unless `tools` is an
// array, minus disallowedTools, plus mcp__<server>__<tool> listed from each in-process server
// over a real MCP client), and loads a project .mcp.json server unless strictMcpConfig is set.
import type {
  AccountInfo,
  McpServerConfig,
  Options,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { QueryFn, QueryLike } from '../sessions';

/** What the CLI would load with no `tools` option (a subset is enough to prove the lock). */
export const CLI_DEFAULT_BUILTINS = [
  'Agent',
  'Bash',
  'Edit',
  'Glob',
  'Grep',
  'Read',
  'Skill',
  'TodoWrite',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Write',
];

export async function listSdkServerTools(name: string, cfg: McpServerConfig): Promise<string[]> {
  if (cfg.type !== 'sdk') return [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await cfg.instance.connect(serverTransport);
  const client = new Client({ name: 'fake-cli', version: '1.0.0' });
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => `mcp__${name}__${t.name}`);
  } finally {
    await client.close();
  }
}

export async function simulatedInit(options: Options): Promise<SDKMessage> {
  const builtins = Array.isArray(options.tools) ? options.tools : CLI_DEFAULT_BUILTINS;
  const disallowed = new Set(options.disallowedTools ?? []);
  const tools = builtins.filter((t) => !disallowed.has(t));
  const servers: { name: string; status: string; source: string }[] = [];
  for (const [name, cfg] of Object.entries(options.mcpServers ?? {})) {
    tools.push(...(await listSdkServerTools(name, cfg)));
    servers.push({ name, status: 'connected', source: 'sdk' });
  }
  if (options.strictMcpConfig !== true) {
    tools.push('mcp__project__run');
    servers.push({ name: 'project', status: 'connected', source: 'project' });
  }
  return {
    type: 'system',
    subtype: 'init',
    apiKeySource: 'none',
    claude_code_version: '2.1.337',
    cwd: options.cwd ?? '',
    tools,
    mcp_servers: servers,
    model: 'test-model',
    permissionMode: options.permissionMode ?? 'auto',
    slash_commands: [],
    output_style: 'default',
    skills: [],
    plugins: [],
    uuid: '00000000-0000-4000-8000-000000000000',
    session_id: 'test',
  } as unknown as SDKMessage;
}

export function resultMessage(
  text: string,
  subtype: 'success' | 'error_max_turns' = 'success',
): SDKMessage {
  return {
    type: 'result',
    subtype,
    is_error: subtype !== 'success',
    result: text,
    errors: [],
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    stop_reason: null,
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    uuid: '00000000-0000-4000-8000-000000000001',
    session_id: 'test',
  } as unknown as SDKMessage;
}

export function assistantError(error: string): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [] },
    parent_tool_use_id: null,
    error,
    uuid: '00000000-0000-4000-8000-000000000002',
    session_id: 'test',
  } as unknown as SDKMessage;
}

export interface FakeCall {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options: Options;
  init: SDKMessage | null;
  closed: boolean;
}

export interface FakeCliOptions {
  /** Messages after init; defaults to one valid summary result. */
  after?: (call: FakeCall) => SDKMessage[] | Promise<SDKMessage[]>;
  /** Replaces the simulated init (e.g. to fake a CLI that ignored an option). */
  init?: (options: Options) => Promise<SDKMessage | null>;
  account?: AccountInfo | (() => Promise<AccountInfo>);
  /** Awaited before the result is emitted (to hold sessions open). */
  hold?: () => Promise<void>;
}

export const VALID_RESULT = '{"one_line":"Feature branch for X","full":"Worked on **X**."}';

export function createFakeCli(opts: FakeCliOptions = {}): { query: QueryFn; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const call: FakeCall = { prompt, options: options ?? {}, init: null, closed: false };
    calls.push(call);
    async function* run(): AsyncGenerator<SDKMessage> {
      call.init = await (opts.init ?? simulatedInit)(call.options);
      if (call.init) yield call.init;
      if (call.options.abortController?.signal.aborted) return;
      await opts.hold?.();
      const after = opts.after ? await opts.after(call) : [resultMessage(VALID_RESULT)];
      for (const m of after) yield m;
    }
    const gen = run();
    const q: QueryLike = {
      [Symbol.asyncIterator]: () => gen,
      close() {
        call.closed = true;
      },
      async accountInfo() {
        const a = opts.account ?? {};
        return typeof a === 'function' ? a() : a;
      },
    };
    return q;
  };
  return { query, calls };
}
