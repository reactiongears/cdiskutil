// Scenario presets for the fake IPC client. Under `npm run dev:renderer`, pick one with
// `?scenario=<name>` (optionally `&latency=<ms>`), e.g. http://localhost:5173/?scenario=docker-not-running.
import type { DockerInfo, ScanResult } from '@shared/contracts';
import type { FixtureData } from './fixtures';

export type ScanScenario = 'ok' | 'empty' | 'failed' | 'permission_denied' | 'large';
export type DockerScenario = DockerInfo['state'];
/** `expired`: auth:status still says signed in, but the session is rejected where it is used. */
export type AuthScenario = 'signed_in' | 'signed_out' | 'expired';
export type SummariesScenario = 'ready' | 'pending' | 'disabled' | 'agent_unavailable' | 'failed';
/** `failed` / `skipped_changed` apply to the first removable item of each cleanup run. */
export type CleanupScenario = 'ok' | 'failed' | 'skipped_changed';

export interface FakeClientOptions {
  scan?: ScanScenario;
  docker?: DockerScenario;
  auth?: AuthScenario;
  summaries?: SummariesScenario;
  cleanup?: CleanupScenario;
  /** Directory returned by dialog:pickDirectory; null simulates cancelling the dialog. */
  pickDirectory?: string | null;
  /**
   * Whether settings:get reports the delete disclaimer as accepted. Default true, so only a test
   * of the launch gate (or the dev server's `disclaimer-unaccepted` scenario) sees the modal.
   */
  disclaimerAccepted?: boolean;
  /** Delay before each invoke resolves and between streamed events. Default 0. */
  latencyMs?: number;
  /** Delay between a scan's progress events, to watch it run. Defaults to latencyMs. */
  scanStepMs?: number;
  /** Injectable clock (epoch ms); plan expiry and confirmation tokens follow it. */
  now?: () => number;
  /** Replaces the fixture dataset (tests use this to corrupt a fixture). */
  data?: FixtureData;
  /** Replaces the scan used for the 'large' scenario. */
  largeScan?: ScanResult;
}

export const SCENARIOS = {
  default: {},
  // A scan that takes about 15 s instead of a blink, so the progress UI can be watched.
  scanning: { scanStepMs: 700 },
  empty: { scan: 'empty' },
  'scan-failed': { scan: 'failed' },
  'permission-denied': { scan: 'permission_denied' },
  large: { scan: 'large' },
  'docker-not-installed': { docker: 'not_installed' },
  'docker-not-running': { docker: 'not_running' },
  'docker-timed-out': { docker: 'timed_out' },
  'docker-unsupported-context': { docker: 'unsupported_context' },
  'docker-ok': { docker: 'ok' },
  'signed-out': { auth: 'signed_out' },
  'auth-expired': { auth: 'expired' },
  'summaries-pending': { summaries: 'pending' },
  'cleanup-failed': { cleanup: 'failed' },
  'cleanup-skipped-changed': { cleanup: 'skipped_changed' },
  'disclaimer-unaccepted': { disclaimerAccepted: false },
} as const satisfies Record<string, FakeClientOptions>;

export type ScenarioName = keyof typeof SCENARIOS;

export const SCENARIO_NAMES = Object.keys(SCENARIOS) as ScenarioName[];

export function isScenarioName(value: string): value is ScenarioName {
  return Object.hasOwn(SCENARIOS, value);
}

/** Options for a `?scenario=` query string; an unknown or missing name gives the default data. */
export function scenarioFromSearch(search: string): FakeClientOptions {
  const params = new URLSearchParams(search);
  const name = params.get('scenario');
  const latency = Number(params.get('latency'));
  const options: FakeClientOptions = {};
  if (name !== null) {
    if (isScenarioName(name)) Object.assign(options, SCENARIOS[name]);
    else console.warn(`[fake-ipc] unknown scenario "${name}"; known: ${SCENARIO_NAMES.join(', ')}`);
  }
  if (params.has('latency') && Number.isFinite(latency) && latency >= 0) {
    options.latencyMs = latency;
  }
  return options;
}
