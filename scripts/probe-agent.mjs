// `npm run probe:agent` (runs after `electron-vite build`). Finds the built agent-host bundle
// (the out/main chunk that carries the probe flag literal) and runs it with plain node and no IPC
// channel, which makes src/utility/agent-host/index.ts run the one-query probe
// (src/utility/agent-host/probe-agent.ts). Exit code and output are the probe's.
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const PROBE_FLAG = '--cdu-probe-agent';
const chunksDir = path.resolve(import.meta.dirname, '..', 'out', 'main', 'chunks');

async function findBundle() {
  let names;
  try {
    names = await readdir(chunksDir);
  } catch {
    throw new Error(`no build output in ${chunksDir}; run electron-vite build first`);
  }
  const hits = [];
  for (const name of names) {
    if (!name.endsWith('.js')) continue;
    const file = path.join(chunksDir, name);
    const text = await readFile(file, 'utf8');
    if (text.includes(`"${PROBE_FLAG}"`) || text.includes(`'${PROBE_FLAG}'`)) hits.push(file);
  }
  if (hits.length !== 1) {
    throw new Error(`expected one agent-host bundle in ${chunksDir}, found ${hits.length}`);
  }
  return hits[0];
}

try {
  const bundle = await findBundle();
  // stdio without an 'ipc' entry: the bundle sees no process.send and runs the probe.
  const child = spawn(process.execPath, [bundle, PROBE_FLAG], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('exit', (code, signal) => {
    process.exitCode = signal ? 1 : (code ?? 1);
  });
  child.on('error', (err) => {
    console.error(`probe:agent could not start node: ${err.message}`);
    process.exitCode = 1;
  });
} catch (err) {
  console.error(`probe:agent: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
