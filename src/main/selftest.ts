import type { App, BrowserWindow, Net } from 'electron';
import { APP_ENTRY_URL, APP_ORIGIN, RENDERER_CSP } from './app-protocol';

// `npm run smoke:selftest` (CDU_SELFTEST=1): loads the real window over app://, fails on any console
// error, CSP violation, load failure, preload error or renderer crash, checks the bridge and the
// served CSP, then exits 0 (pass) or 1 (fail).

export interface SelftestDeps {
  app: Pick<App, 'exit'>;
  window: BrowserWindow;
  net: Pick<Net, 'fetch'>;
  timeoutMs?: number;
  settleMs?: number;
}

interface PageProbe {
  href: string;
  hasCdu: boolean;
  cduKeys: number;
  rendered: boolean;
}

const PAGE_PROBE = `(() => ({
  href: location.href,
  hasCdu: typeof window.cdu === 'object' && window.cdu !== null,
  cduKeys: window.cdu ? Object.keys(window.cdu).length : 0,
  rendered: (document.getElementById('root')?.childElementCount ?? 0) > 0,
}))()`;

function log(line: string): void {
  process.stdout.write(`[selftest] ${line}\n`);
}

export function runSelftest({
  app,
  window,
  net,
  timeoutMs = 20_000,
  settleMs = 750,
}: SelftestDeps): Promise<number> {
  const failures: string[] = [];
  const fail = (reason: string) => {
    failures.push(reason);
    log(`FAIL ${reason}`);
  };
  const wc = window.webContents;

  wc.on('console-message', (event) => {
    const { level, message } = event;
    if (level === 'error') fail(`console error: ${message}`);
    else if (/content.security.policy/i.test(message)) fail(`CSP message (${level}): ${message}`);
  });
  wc.on('did-fail-load', (_event, code, description, url) =>
    fail(`did-fail-load ${code} ${description} ${url}`),
  );
  wc.on('preload-error', (_event, _path, error) => fail(`preload-error: ${error.message}`));
  wc.on('render-process-gone', (_event, details) => fail(`render-process-gone: ${details.reason}`));
  process.on('unhandledRejection', (reason) => fail(`main unhandledRejection: ${String(reason)}`));

  const loaded = new Promise<void>((resolve) => wc.once('did-finish-load', () => resolve()));
  const timeout = new Promise<'timeout'>((resolve) =>
    setTimeout(() => resolve('timeout'), timeoutMs).unref(),
  );

  const checks = async () => {
    await loaded;
    await new Promise((resolve) => setTimeout(resolve, settleMs));

    const probe = (await wc.executeJavaScript(PAGE_PROBE)) as PageProbe;
    const href = new URL(probe.href);
    if (href.protocol !== APP_ORIGIN.protocol || href.host !== APP_ORIGIN.host) {
      fail(`renderer not served over app:// (${probe.href})`);
    }
    if (!probe.hasCdu || probe.cduKeys === 0) fail('window.cdu missing in renderer');
    if (!probe.rendered) fail('renderer did not mount into #root');
    log(`renderer ${probe.href} window.cdu keys=${probe.cduKeys} rendered=${probe.rendered}`);

    const entry = await net.fetch(APP_ENTRY_URL);
    const csp = entry.headers.get('content-security-policy');
    if (entry.status !== 200) fail(`entry status ${entry.status}`);
    if (csp !== RENDERER_CSP) fail(`entry CSP mismatch: ${String(csp)}`);
    else log('entry CSP header matches spec 5.4');

    const escape = await net.fetch(
      `${APP_ORIGIN.protocol}//${APP_ORIGIN.host}/..%2f..%2fpackage.json`,
    );
    if (escape.status !== 404) fail(`traversal request returned ${escape.status}`);
    else log('encoded traversal refused (404)');
  };

  return Promise.race([checks().then(() => 'done' as const), timeout])
    .then((outcome) => {
      if (outcome === 'timeout') fail(`timed out after ${timeoutMs} ms`);
    })
    .catch((err: unknown) =>
      fail(`selftest threw: ${err instanceof Error ? err.message : String(err)}`),
    )
    .then(() => {
      const code = failures.length === 0 ? 0 : 1;
      log(code === 0 ? 'PASS' : `FAILED (${failures.length})`);
      app.exit(code);
      return code;
    });
}
