// Constants shared by main, scanner and renderer. No imports.

/** Top-level directory names that clear_build_dirs may remove (never anything else). */
export const BUILD_DIR_NAMES = [
  'node_modules',
  '.next',
  'dist',
  'build',
  '.turbo',
  'coverage',
  'test-results',
] as const;

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const PLAN_TTL_MS = 15 * 60 * 1000;
export const CONFIRMATION_TOKEN_TTL_MS = 60 * 1000;
export const MAX_LIVE_PLANS = 20;

/** Docker image and container ids accepted anywhere an id reaches a command. */
export const DOCKER_ID_RE = /^[a-f0-9]{12,64}$/;

/** Docker volume names (never starts with '-' so it cannot be read as a flag). */
export const DOCKER_VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Bulk Docker actions; ids of dk:action:<id> items. */
export const DOCKER_ACTION_IDS = ['builder-prune', 'image-prune'] as const;

/** Container mount destinations that signal database data. */
export const DB_MOUNT_PATHS = [
  '/var/lib/postgresql/data',
  '/var/lib/mysql',
  '/data/db',
  '/var/lib/redis',
] as const;

/** Image repository names that signal a database. */
export const DB_IMAGE_NAMES = [
  'postgres',
  'mysql',
  'mariadb',
  'mongo',
  'redis',
  'supabase',
] as const;

/** Volume names that signal a database. */
export const DB_VOLUME_NAME_RE = /(pg|postgres|mysql|mongo|redis|supabase)/i;

/** Exact hostnames shell:openExternal will open (https only). */
export const EXTERNAL_LINK_HOSTS = [
  'github.com',
  'docs.docker.com',
  'docs.anthropic.com',
  'claude.ai',
] as const;

/**
 * The warning the user must accept before the app can be used (launch gate) and that is repeated
 * beside the Delete button on the confirmation sheet. The one place this wording lives.
 */
export const DELETE_DISCLAIMER =
  'This application deletes items forever and they cannot be recovered. Use at your own risk and be mindful of what you agree to have it delete.';

export const STDERR_SUMMARY_MAX = 500;
export const CHAT_TEXT_MAX = 4000;
export const ITEM_ID_MAX = 4096;
