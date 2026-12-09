// `npm run probe:agent` (via scripts/probe-agent.mjs, which runs the built agent-host bundle
// with --cdu-probe-agent). One tiny single-turn summary-type query through buildHardenedOptions
// with the real SDK and the located claude binary (env = fixed PATH + HOME only).
// Passes when the init tool list equals the session allowlist and a result message arrives;
// prints `signed_out` and exits 0 when Claude is not signed in.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { createScratchDir, removeScratchDir } from '@node/fs/scratch-dir';
import {
  CLAUDE_MIN_VERSION,
  RECOMMENDED_CLAUDE_VERSION,
  ToolLocator,
  compareVersions,
} from '@node/tool-locator';
import { AgentSessions, defaultSessionDeps } from './sessions';
import { SUMMARY_ALLOWED_TOOLS } from './sdk-options';

export const PROBE_PROMPT =
  'Connectivity check. Do not call any tool. Reply with exactly {"one_line":"ok","full":"ok"}';

async function sdkVersion(): Promise<string> {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve('@anthropic-ai/claude-agent-sdk');
    const pkg = JSON.parse(
      await readFile(path.join(path.dirname(entry), 'package.json'), 'utf8'),
    ) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface ProbeIo {
  log(line: string): void;
}

export async function runAgentProbe(io: ProbeIo = { log: (l) => console.log(l) }): Promise<number> {
  const locator = new ToolLocator();
  const tools = await locator.locateAll();
  const sdk = await sdkVersion();
  io.log(`sdk: @anthropic-ai/claude-agent-sdk ${sdk}`);
  io.log(
    `claude: ${tools.claude.found ? `${tools.claude.path} ${tools.claude.version ?? 'unknown'}` : 'not found'}` +
      (tools.claude.found && !tools.claude.compatible
        ? ` (below the supported floor ${CLAUDE_MIN_VERSION})`
        : tools.claude.found &&
            tools.claude.version !== null &&
            compareVersions(tools.claude.version, RECOMMENDED_CLAUDE_VERSION) < 0
          ? ` (supported; older than the recommended ${RECOMMENDED_CLAUDE_VERSION})`
          : ''),
  );
  if (!tools.claude.found || tools.claude.path === null) {
    io.log('result: fail (claude not found)');
    return 1;
  }

  const scratch = await createScratchDir();
  const emptyCwd = path.join(scratch, 'empty');
  const worktree = path.join(scratch, 'wt');
  try {
    await mkdir(emptyCwd, { mode: 0o700 });
    await chmod(emptyCwd, 0o700);
    await mkdir(worktree, { mode: 0o700 });
    await writeFile(path.join(worktree, 'README.md'), '# probe\n');

    const sessions = new AgentSessions(defaultSessionDeps, {
      claudePath: tools.claude.path,
      agentPath: locator.agentPath(),
      home: homedir(),
      emptyCwd,
      gitPath: tools.git.path,
    });

    const auth = await sessions.authStatus(true);
    io.log(`auth: ${auth}`);
    if (auth === 'signed_out') {
      io.log('signed_out');
      return 0;
    }

    const report = await sessions.runReport({
      sessionType: 'summary',
      prompt: PROBE_PROMPT,
      worktreeRoot: worktree,
      maxTurns: 1,
    });
    if (!('init' in report)) {
      io.log(`result: fail (${report.ok ? 'no report' : report.error.message})`);
      return 1;
    }
    if (report.authFailed) {
      io.log('signed_out');
      return 0;
    }
    const initTools = report.init?.tools ?? null;
    io.log(`init.claude_code_version: ${report.init?.claudeCodeVersion ?? 'none'}`);
    io.log(`init.tools: ${initTools === null ? 'none' : JSON.stringify(initTools)}`);
    io.log(`init.mcp_servers: ${JSON.stringify(report.init?.mcpServers ?? [])}`);
    io.log(`init.permissionMode: ${report.init?.permissionMode ?? 'none'}`);
    io.log(`expected.tools: ${JSON.stringify(SUMMARY_ALLOWED_TOOLS)}`);
    io.log(`result.seen: ${report.resultSeen} (${report.resultSubtype ?? 'none'})`);
    io.log(
      `outcome: ${report.outcome.ok ? `ok ${JSON.stringify(report.outcome.summary)}` : `${report.outcome.error.code} ${report.outcome.error.message}`}`,
    );
    const toolsMatch =
      initTools !== null &&
      initTools.length === SUMMARY_ALLOWED_TOOLS.length &&
      [...initTools].sort().every((t, i) => t === [...SUMMARY_ALLOWED_TOOLS].sort()[i]);
    const pass = toolsMatch && report.resultSeen;
    io.log(`result: ${pass ? 'pass' : 'fail'}`);
    return pass ? 0 : 1;
  } finally {
    await removeScratchDir(scratch);
  }
}
