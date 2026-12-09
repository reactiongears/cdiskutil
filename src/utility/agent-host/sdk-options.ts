// Hardened Agent SDK options shared by every agent-host session (spec 5.3).
//
// Option names are checked against @anthropic-ai/claude-agent-sdk@0.3.337 sdk.d.ts (`Options`):
//   tools: []                -> "`[]` (empty array) - Disable all built-in tools"
//   disallowedTools          -> also blocks harness-internal direct calls; belt and braces
//   allowedTools             -> only the session's mcp__ names
//   mcpServers + strictMcpConfig -> only our in-process server; no .mcp.json, user or plugin servers
//   permissionMode 'default' -> manual approvals through canUseTool; never bypass/acceptEdits/auto
//   settingSources []        -> "SDK isolation mode": no user/project/local settings, hooks or CLAUDE.md
//   settings (flag layer)    -> disableAllHooks, no claude.ai skill/plugin sync, no auto-memory
//   persistSession false     -> no transcript under ~/.claude/projects
//   verbatimPrompts true     -> no @path expansion or slash-command dispatch of untrusted text
//   env                      -> REPLACES the subprocess env: exactly PATH (ToolLocator), HOME and
//                               USER (the CLI keys its macOS keychain login by $USER; without it a
//                               signed-in user reads as signed out). No API key or token, ever.
//   pathToClaudeCodeExecutable -> the absolute claude path from main; `executable` stays unset
//   systemPrompt (custom)    -> no Claude Code preset, so no cwd/git-status/memory sections
import path from 'node:path';
import type {
  CanUseTool,
  McpSdkServerConfigWithInstance,
  Options,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import { READ_TOOL_NAMES, READ_TOOLS_SERVER_NAME } from './read-tools';
import { DOCKER_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from './prompts';

export type SessionType = 'summary' | 'docker_read';

export function mcpToolName(server: string, toolName: string): string {
  return `mcp__${server}__${toolName}`;
}

/** The exact tool list a summary session's init message must report. */
export const SUMMARY_ALLOWED_TOOLS: readonly string[] = Object.freeze(
  READ_TOOL_NAMES.map((name) => mcpToolName(READ_TOOLS_SERVER_NAME, name)),
);
/** The Docker-read session has no tools at all. */
export const DOCKER_ALLOWED_TOOLS: readonly string[] = Object.freeze([]);

export function allowedToolsFor(sessionType: SessionType): readonly string[] {
  return sessionType === 'summary' ? SUMMARY_ALLOWED_TOOLS : DOCKER_ALLOWED_TOOLS;
}

/**
 * Every built-in tool name: the SDK 0.3.337 runtime's built-in list, its legacy aliases
 * (Task, KillShell, KillBash, ListPeers, Brief, ListMcpResources, ReadMcpResource,
 * ReadMcpResourceDir, ProposeGoal) and older names (LS, MultiEdit, BashOutput, NotebookRead,
 * SlashCommand). `tools: []` already removes them; this list is the second lock.
 */
export const BUILTIN_TOOL_NAMES: readonly string[] = Object.freeze([
  'Agent',
  'Artifact',
  'AskUserQuestion',
  'Bash',
  'BashOutput',
  'Brief',
  'ClaudeDesign',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Edit',
  'EndConversation',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'KillBash',
  'KillShell',
  'LS',
  'LSP',
  'ListAgents',
  'ListMcpResources',
  'ListMcpResourcesTool',
  'ListPeers',
  'Monitor',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'OfferChromeSetup',
  'PowerShell',
  'Projects',
  'ProposeGoal',
  'PushNotification',
  'Read',
  'ReadMcpResource',
  'ReadMcpResourceDir',
  'ReadMcpResourceDirTool',
  'ReadMcpResourceTool',
  'ReadNotifications',
  'RemoteTrigger',
  'ReportFindings',
  'ScheduleWakeup',
  'SendFeedback',
  'SendMessage',
  'SendUserFile',
  'SendUserMessage',
  'SetGoal',
  'ShareOnboardingGuide',
  'ShowOnboardingRolePicker',
  'Skill',
  'SlashCommand',
  'SubagentHandback',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskStop',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
  'WaitForMcpServers',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
  'propose_skills',
]);

/**
 * Flag-layer settings (highest user-controlled priority). settingSources: [] already keeps
 * filesystem settings out; these switch off what could still arrive from elsewhere.
 */
export const HARDENED_FLAG_SETTINGS = Object.freeze({
  disableAllHooks: true,
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  autoMemoryEnabled: false,
  enableAllProjectMcpServers: false,
});

export const DEFAULT_MAX_TURNS: Record<SessionType, number> = {
  summary: 8,
  docker_read: 1,
};

const DENY_MESSAGE = 'This tool is not available in this session.';

/**
 * Default-deny permission callback. It never executes anything: it only answers. A name on the
 * allowlist is allowed only when, for an mcp__ tool, the CLI reports our own in-process server
 * (source 'sdk' and our server name); anything else is denied.
 */
export function createCanUseTool(
  allowed: readonly string[],
  serverName: string | null,
): CanUseTool {
  const allow = new Set(allowed);
  return async (toolName, input, options): Promise<PermissionResult> => {
    const deny: PermissionResult = {
      behavior: 'deny',
      message: DENY_MESSAGE,
      decisionClassification: 'config',
    };
    if (typeof toolName !== 'string' || !allow.has(toolName)) return deny;
    const server = options?.mcpServer;
    if (server !== undefined && (server.source !== 'sdk' || server.name !== serverName)) {
      return deny;
    }
    return { behavior: 'allow', updatedInput: input, decisionClassification: 'config' };
  };
}

export interface HardenedOptionsInput {
  sessionType: SessionType;
  /** Absolute path of the located claude binary (passed in by main). */
  claudePath: string;
  /** ToolLocator's fixed PATH. */
  agentPath: string;
  home: string;
  /** The login short name (os.userInfo().username); not a secret. */
  user: string;
  /** The empty agent cwd; never the worktree. */
  cwd: string;
  /** Required for summary sessions, forbidden for Docker-read sessions. */
  readToolsServer?: McpSdkServerConfigWithInstance;
  abortController?: AbortController;
  maxTurns?: number;
  model?: string;
}

/** macOS short names: letters, digits, `_`, `-`, `.`. */
const USER_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

function assertAbsolute(name: string, value: string): void {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error(`${name} must be an absolute path`);
  }
}

/** Builds the options object for one session; throws on any unsafe input. */
export function buildHardenedOptions(input: HardenedOptionsInput): Options {
  const { sessionType } = input;
  assertAbsolute('claudePath', input.claudePath);
  assertAbsolute('home', input.home);
  assertAbsolute('cwd', input.cwd);
  if (
    typeof input.agentPath !== 'string' ||
    input.agentPath.length === 0 ||
    input.agentPath.includes('\0') ||
    !input.agentPath.split(':').every((dir) => path.isAbsolute(dir))
  ) {
    throw new Error('agentPath must be a list of absolute directories');
  }
  if (typeof input.user !== 'string' || !USER_NAME_RE.test(input.user)) {
    throw new Error('user must be a plain login name');
  }

  const allowed = allowedToolsFor(sessionType);
  let mcpServers: Options['mcpServers'];
  let serverName: string | null = null;
  if (sessionType === 'summary') {
    const server = input.readToolsServer;
    if (server === undefined || server.type !== 'sdk' || server.name !== READ_TOOLS_SERVER_NAME) {
      throw new Error('summary sessions need the in-process read tools server');
    }
    serverName = READ_TOOLS_SERVER_NAME;
    mcpServers = { [READ_TOOLS_SERVER_NAME]: server };
  } else {
    if (input.readToolsServer !== undefined) {
      throw new Error('Docker-read sessions take no MCP server');
    }
    mcpServers = {};
  }

  const options: Options = {
    cwd: input.cwd,
    tools: [],
    allowedTools: [...allowed],
    disallowedTools: [...BUILTIN_TOOL_NAMES],
    mcpServers,
    strictMcpConfig: true,
    permissionMode: 'default',
    canUseTool: createCanUseTool(allowed, serverName),
    settingSources: [],
    settings: { ...HARDENED_FLAG_SETTINGS },
    plugins: [],
    persistSession: false,
    verbatimPrompts: true,
    includePartialMessages: false,
    env: { PATH: input.agentPath, HOME: input.home, USER: input.user },
    pathToClaudeCodeExecutable: input.claudePath,
    systemPrompt: sessionType === 'summary' ? SUMMARY_SYSTEM_PROMPT : DOCKER_SYSTEM_PROMPT,
    maxTurns: input.maxTurns ?? DEFAULT_MAX_TURNS[sessionType],
  };
  if (input.abortController) options.abortController = input.abortController;
  if (input.model !== undefined) options.model = input.model;
  return options;
}
