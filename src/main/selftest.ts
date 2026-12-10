import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { App, BrowserWindow, Net, WebContents } from 'electron';
import { DELETE_DISCLAIMER, ScannerEventSchema, ScannerResponseSchema } from '@shared/contracts';
import { APP_ENTRY_URL, APP_ORIGIN, RENDERER_CSP } from './app-protocol';
import { createUtilityHost, type UtilityHostDeps } from './utility/utility-host';

// `npm run smoke:selftest` (CDU_SELFTEST=1): loads the real window over app://, fails on any console
// error, CSP violation, load failure, preload error or renderer crash, checks the bridge and the
// served CSP, forks the scanner utility process and completes a ping round trip over port-rpc,
// then exits 0 (pass) or 1 (fail).
//
// With a fixture (CDU_DEV_ROOTS pointing at scripts/make-smoke-fixture.sh's output; index.ts hands
// the resolved roots in) it also drives the real app over the fixture: the scan finds the
// `wt-merged` worktree, the Overview sunburst has paths, and capturePage PNGs of Overview,
// Worktrees, Docker, the first-run wizard and the confirmation sheet land in the screenshot directory. The sheet is
// opened for review only: the self-test never presses Delete, and it checks that the fixture
// worktree is still on disk afterwards. It also checks the delete-disclaimer gate in the real
// window (only the gate shows until it is accepted, and the acceptance persists), then seeds the
// disclaimer as accepted so the rest of the run reaches the screens.

/** How the self-test reaches the scanner: the built entry path and the Electron-bound deps. */
export interface SelftestScanner {
  entryPath: string;
  deps: UtilityHostDeps;
}

/** Fixture run: the scan roots main was given and where the screenshots are written. */
export interface SelftestFixture {
  devRoots: readonly string[];
  screenshotDir: string;
}

export interface SelftestDeps {
  app: Pick<App, 'exit'>;
  window: BrowserWindow;
  net: Pick<Net, 'fetch'>;
  /** When given, the self-test forks the scanner and pings it. */
  scanner?: SelftestScanner;
  /** When given, the self-test also drives the scan, the screens and the confirmation sheet. */
  fixture?: SelftestFixture;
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

async function probeScanner(
  scanner: SelftestScanner,
  fail: (reason: string) => void,
): Promise<void> {
  const host = createUtilityHost({
    name: 'scanner',
    entryPath: scanner.entryPath,
    deps: scanner.deps,
    responseSchema: ScannerResponseSchema,
    eventSchema: ScannerEventSchema,
  });
  host.onCrash((info) => fail(`scanner utility process crashed: ${info.reason}`));
  const nonce = `selftest-${process.pid}`;
  try {
    const startedAt = Date.now();
    const response = await host.request({ type: 'ping', nonce }, { timeoutMs: 10_000 });
    if (response.type !== 'pong' || response.nonce !== nonce) {
      fail(`scanner ping answered with ${JSON.stringify(response)}`);
    } else {
      log(`scanner utility process ping round trip ok (${Date.now() - startedAt} ms)`);
    }
  } catch (err) {
    fail(`scanner ping failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    host.stop();
  }
}

const FIXTURE_TIMEOUT_MS = 120_000;
const POLL_MS = 250;
const SCREEN_SETTLE_MS = 700;
const WAIT_STEP_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Presses the sidebar entry whose label starts with `label`. */
const clickNav = (label: string) =>
  `[...document.querySelectorAll('nav[aria-label="Sections"] button')]
     .find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)}))?.click()`;

/** Presses the first button whose text starts with `label`, optionally inside `scope`. */
const clickButton = (label: string, scope = 'document') =>
  `[...${scope}.querySelectorAll('button')]
     .find((b) => !b.disabled && b.textContent.trim().startsWith(${JSON.stringify(label)}))?.click()`;

/** The path span of the worktree row whose path ends with `/name` and lies under `root`. */
const worktreePathSpan = (root: string, name: string) =>
  `[...document.querySelectorAll('tbody span[title]')].find((s) =>
     s.title.startsWith(${JSON.stringify(`${root}/`)}) && s.title.endsWith(${JSON.stringify(`/${name}`)}))`;

async function waitFor(
  wc: WebContents,
  what: string,
  expression: string,
  fail: (reason: string) => void,
): Promise<boolean> {
  const deadline = Date.now() + WAIT_STEP_MS;
  while (Date.now() < deadline) {
    if ((await wc.executeJavaScript(`Boolean(${expression})`)) === true) return true;
    await sleep(POLL_MS);
  }
  fail(`timed out waiting for ${what}`);
  return false;
}

async function shoot(
  wc: WebContents,
  dir: string,
  name: string,
  fail: (reason: string) => void,
): Promise<void> {
  await sleep(SCREEN_SETTLE_MS);
  const image = await wc.capturePage();
  if (image.isEmpty()) {
    fail(`capturePage returned an empty image for ${name}`);
    return;
  }
  const png = image.toPNG();
  writeFileSync(path.join(dir, name), png);
  log(
    `screenshot ${name} (${image.getSize().width}x${image.getSize().height}, ${png.length} bytes)`,
  );
}

async function reloadPage(wc: WebContents): Promise<void> {
  const reloaded = new Promise<void>((resolve) => wc.once('did-finish-load', () => resolve()));
  wc.reload();
  await reloaded;
}

/**
 * Settings live in the self-test's own userData, so they are set through the real settings:set
 * channel and the page is reloaded to pick them up (the renderer reads them once at load).
 */
async function seedSettings(
  wc: WebContents,
  patch: { firstRunCompleted: boolean; disclaimerAccepted: boolean },
): Promise<void> {
  const saved = (await wc.executeJavaScript(
    `window.cdu.settingsSet(${JSON.stringify(patch)}).then((r) => JSON.stringify(r))`,
  )) as string;
  log(`settings:set ${JSON.stringify(patch)} (${saved.startsWith('{"ok":true') ? 'ok' : saved})`);
  await reloadPage(wc);
}

/** The delete disclaimer is always seeded as accepted: only checkDisclaimerGate looks at the gate. */
const setFirstRunCompleted = (wc: WebContents, completed: boolean): Promise<void> =>
  seedSettings(wc, { firstRunCompleted: completed, disclaimerAccepted: true });

const WIZARD_SHOWN = `[...document.querySelectorAll('h1, h2')].some((h) => h.textContent === 'Welcome to cdiskutil')`;

/** The disclaimer gate's primary button; it stays disabled until the acknowledgement is ticked. */
const GATE_CONTINUE = 'I understand, continue';

/**
 * The delete disclaimer comes before everything else. With it unaccepted the real window (a real
 * <dialog>, which jsdom cannot show) must offer only the gate: its text, its icon (a bundled file
 * served over app:// under the CSP), focus on its checkbox, the primary button blocked and no app
 * shell. Ticking the box and pressing the button saves the acceptance (the wizard follows, as
 * firstRunCompleted is false), and a reload must not bring the gate back.
 */
async function checkDisclaimerGate(wc: WebContents, fail: (reason: string) => void): Promise<void> {
  await seedSettings(wc, { firstRunCompleted: false, disclaimerAccepted: false });
  const gate = `document.querySelector('dialog[open][role="alertdialog"]')`;
  if (!(await waitFor(wc, 'the delete disclaimer', gate, fail))) return;
  const iconLoaded = `(() => { const i = ${gate}?.querySelector('img'); return Boolean(i && i.complete && i.naturalWidth > 0); })()`;
  if (!(await waitFor(wc, 'the disclaimer gate icon to load', iconLoaded, fail))) return;
  const state = (await wc.executeJavaScript(`(() => {
    const gate = ${gate};
    const go = [...gate.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(GATE_CONTINUE)});
    return {
      text: gate.textContent.includes(${JSON.stringify(DELETE_DISCLAIMER)}),
      focused: document.activeElement === gate.querySelector('input[type="checkbox"]'),
      blocked: go?.disabled === true,
      shell: document.querySelector('nav[aria-label="Sections"]') !== null,
    };
  })()`)) as { text: boolean; focused: boolean; blocked: boolean; shell: boolean };
  if (!state.text) fail('the disclaimer gate does not show the disclaimer text');
  if (!state.focused) fail('focus does not start on the disclaimer gate checkbox');
  if (!state.blocked) fail('the gate button is enabled before the disclaimer box is ticked');
  if (state.shell) fail('the app shell is mounted behind the unaccepted disclaimer');
  log(
    'disclaimer gate: shown alone, icon loaded, text exact, focus on the checkbox, button blocked',
  );

  await wc.executeJavaScript(`${gate}.querySelector('input[type="checkbox"]').click()`);
  await wc.executeJavaScript(clickButton(GATE_CONTINUE, gate));
  if (!(await waitFor(wc, 'the first-run wizard after accepting', WIZARD_SHOWN, fail))) return;
  await reloadPage(wc);
  if (!(await waitFor(wc, 'the wizard again after a reload', WIZARD_SHOWN, fail))) return;
  log('disclaimer gate: accepting saved it (the wizard follows and a reload skips the gate)');
}

/** Every table region on the current screen must fit its column: no sideways scrolling. */
async function checkNoSidewaysScroll(
  wc: WebContents,
  screen: string,
  fail: (reason: string) => void,
): Promise<void> {
  const overflow = (await wc.executeJavaScript(
    `[...document.querySelectorAll('[role="region"][aria-label$=" table"]')]
       .map((el) => el.scrollWidth - el.clientWidth)`,
  )) as number[];
  if (overflow.some((px) => px > 1)) {
    fail(`${screen}: a table scrolls sideways (overflow px: ${overflow.join(', ')})`);
  } else log(`${screen}: ${overflow.length} table(s) fit without sideways scrolling`);
}

async function probeFixture(
  wc: WebContents,
  fixture: SelftestFixture,
  fail: (reason: string) => void,
): Promise<void> {
  const root = realpathSync(fixture.devRoots[0] ?? '');
  const merged = worktreePathSpan(root, 'wt-merged');
  mkdirSync(fixture.screenshotDir, { recursive: true });

  // The delete disclaimer comes first; the seeds below then mark it accepted for the rest of the run.
  await checkDisclaimerGate(wc, fail);

  // The first-run wizard shows while firstRunCompleted is false (a fresh userData). Capture it, then
  // mark it finished so the screens below are reachable; the wizard itself never starts a scan.
  await setFirstRunCompleted(wc, false);
  if (await waitFor(wc, 'the first-run wizard', WIZARD_SHOWN, fail)) {
    await shoot(wc, fixture.screenshotDir, 'first-run.png', fail);
  }
  await setFirstRunCompleted(wc, true);
  if (
    !(await waitFor(
      wc,
      'the app shell',
      `document.querySelector('nav[aria-label="Sections"]')`,
      fail,
    ))
  ) {
    return;
  }

  // A fresh scan of the fixture: the self-test's cache may still hold a previous run's roots.
  await wc.executeJavaScript(`window.cdu.scanStart({ force: true })`);
  await wc.executeJavaScript(clickNav('Worktrees'));
  if (!(await waitFor(wc, 'the wt-merged worktree row', merged, fail))) return;
  // The launch scan (started once the wizard is done) and the forced one above may overlap: wait
  // until the header no longer says "Scanning" before measuring and taking screenshots.
  const idle = `!document.body.innerText.includes('Scanning')`;
  if (!(await waitFor(wc, 'the scan to finish', idle, fail))) return;
  await sleep(SCREEN_SETTLE_MS);
  if (!(await waitFor(wc, 'the scan to stay finished', idle, fail))) return;
  const rows = (await wc.executeJavaScript(
    `document.querySelectorAll('tbody span[title]').length`,
  )) as number;
  log(`Worktrees screen: wt-merged row present, ${rows} worktree rows`);
  await checkNoSidewaysScroll(wc, 'Worktrees', fail);
  await shoot(wc, fixture.screenshotDir, 'worktrees.png', fail);

  await wc.executeJavaScript(clickNav('Overview'));
  if (
    !(await waitFor(wc, 'sunburst paths', `document.querySelector('svg path[data-arc-id]')`, fail))
  ) {
    return;
  }
  const paths = (await wc.executeJavaScript(
    `document.querySelectorAll('svg path[data-arc-id]').length`,
  )) as number;
  if (paths > 0) log(`Overview: sunburst has ${paths} paths`);
  else fail('the sunburst has no paths');
  await shoot(wc, fixture.screenshotDir, 'overview.png', fail);

  await wc.executeJavaScript(clickNav('Docker'));
  await checkNoSidewaysScroll(wc, 'Docker', fail);
  await shoot(wc, fixture.screenshotDir, 'docker.png', fail);

  // Confirmation sheet, review only: select wt-merged, queue it, open Review and delete.
  await wc.executeJavaScript(clickNav('Worktrees'));
  if (!(await waitFor(wc, 'the wt-merged row again', merged, fail))) return;
  const selected = await wc.executeJavaScript(
    `(() => { const box = (${merged}).closest('tr')?.querySelector('input[type="checkbox"]');
       if (!box || box.disabled) return false; box.click(); return true; })()`,
  );
  if (selected !== true) return fail('wt-merged cannot be selected');
  if (
    !(await waitFor(
      wc,
      'the Add to cleanup queue button',
      `[...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('Add'))`,
      fail,
    ))
  )
    return;
  await wc.executeJavaScript(clickButton('Add'));
  await wc.executeJavaScript(clickNav('Cleanup queue'));
  if (
    !(await waitFor(
      wc,
      'the Review and delete button',
      `[...document.querySelectorAll('button')].some((b) => !b.disabled && b.textContent.trim() === 'Review and delete')`,
      fail,
    ))
  )
    return;
  await wc.executeJavaScript(clickButton('Review and delete'));
  const sheetReady = `(() => { const d = document.querySelector('dialog[open]');
    return d && d.textContent.includes('Total') && [...d.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('Delete')); })()`;
  if (!(await waitFor(wc, 'the confirmation sheet', sheetReady, fail))) return;
  await shoot(wc, fixture.screenshotDir, 'confirm-sheet.png', fail);

  // Close the sheet with Cancel. The Delete button is never pressed.
  await wc.executeJavaScript(clickButton('Cancel', `document.querySelector('dialog[open]')`));
  await waitFor(wc, 'the sheet to close', `!document.querySelector('dialog[open]')`, fail);

  const mergedPath = path.join(root, 'wt-merged');
  if (existsSync(mergedPath)) log('no cleanup ran: wt-merged is still on disk');
  else fail('wt-merged is gone: the self-test must never run a cleanup');
}

export function runSelftest({
  app,
  window,
  net,
  scanner,
  fixture,
  timeoutMs = fixture === undefined ? 20_000 : FIXTURE_TIMEOUT_MS,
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

    if (scanner) await probeScanner(scanner, fail);
    if (fixture) await probeFixture(wc, fixture, fail);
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
