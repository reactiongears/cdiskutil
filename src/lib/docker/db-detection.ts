// Database-signal detection for Docker volumes (spec 4.3). Pure; no node:* imports.
//
// A volume carries a database signal when a container that mounts it uses a database data
// directory, when that container runs a database image, or when the volume name itself
// looks like database storage. A volume with none of these has no signal (Review, not Safe).
import { DB_IMAGE_NAMES, DB_MOUNT_PATHS, DB_VOLUME_NAME_RE } from '@shared/contracts';

export type DbSignalSource = 'mount_destination' | 'image_name' | 'volume_name';

export interface DbSignal {
  source: DbSignalSource;
  /** The path, image name or volume name that matched (never a host path). */
  match: string;
}

export interface DbDetectionInput {
  volumeName: string;
  /** Destination paths inside the containers that mount this volume. */
  mountDestinations: readonly string[];
  /** Image references (repo[:tag]) of the containers that mount this volume. */
  imageNames: readonly string[];
}

function stripTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end -= 1;
  return p.slice(0, end);
}

/** Exact match, or the destination sits below a known database data directory. */
export function matchesDbMountPath(destination: string): string | null {
  const dest = stripTrailingSlashes(destination);
  for (const known of DB_MOUNT_PATHS) {
    if (dest === known || dest.startsWith(`${known}/`)) return known;
  }
  return null;
}

/** Splits `host:5000/ns/name:tag@sha256:..` into its path segments (no host, tag or digest). */
function imageSegments(ref: string): string[] {
  const noDigest = ref.split('@')[0] ?? '';
  const parts = noDigest.split('/').filter((s) => s.length > 0);
  if (parts.length > 1) {
    const first = parts[0] ?? '';
    // A registry host has a dot, a port, or is localhost.
    if (first.includes('.') || first.includes(':') || first === 'localhost') parts.shift();
  }
  const last = parts.length - 1;
  if (last >= 0) parts[last] = (parts[last] ?? '').split(':')[0] ?? '';
  return parts.map((s) => s.toLowerCase());
}

/**
 * The database image name an image reference matches, or null. A path segment matches when it
 * equals a known name or extends one (postgres -> postgresql, mongo -> mongodb), so this errs
 * toward flagging a volume rather than missing one.
 */
export function matchesDbImageName(imageRef: string): string | null {
  for (const segment of imageSegments(imageRef)) {
    for (const name of DB_IMAGE_NAMES) {
      if (segment === name || segment.startsWith(name)) return name;
    }
  }
  return null;
}

export function matchesDbVolumeName(volumeName: string): boolean {
  return DB_VOLUME_NAME_RE.test(volumeName);
}

/** First signal found (mount destination, then image name, then volume name), or null. */
export function detectDbSignal(input: DbDetectionInput): DbSignal | null {
  for (const destination of input.mountDestinations) {
    const known = matchesDbMountPath(destination);
    if (known !== null) return { source: 'mount_destination', match: known };
  }
  for (const imageName of input.imageNames) {
    const known = matchesDbImageName(imageName);
    if (known !== null) return { source: 'image_name', match: known };
  }
  if (matchesDbVolumeName(input.volumeName)) {
    return { source: 'volume_name', match: input.volumeName };
  }
  return null;
}
