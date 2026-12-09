/// <reference types="electron-vite/node" />
// The only file that imports src/utility/** (enforced by cdu/import-boundaries). electron-vite
// builds each `?modulePath` import as its own bundle and gives back the built file's path,
// which UtilityHost passes to utilityProcess.fork.
import agentHostEntry from '../../utility/agent-host/index?modulePath';
import scannerEntry from '../../utility/scanner/index?modulePath';

export const UTILITY_ENTRIES = {
  scanner: scannerEntry,
  agentHost: agentHostEntry,
} as const;

export type UtilityEntryName = keyof typeof UTILITY_ENTRIES;
