import { z } from 'zod';
import { DOCKER_ACTION_IDS, DOCKER_ID_RE, DOCKER_VOLUME_NAME_RE, ITEM_ID_MAX } from './policy';

export const DockerItemKindSchema = z.enum(['image', 'container', 'volume', 'action']);
export type DockerItemKind = z.infer<typeof DockerItemKindSchema>;

export type ParsedItemId =
  { kind: 'worktree'; path: string } | { kind: 'docker'; dockerKind: DockerItemKind; id: string };

const WT_PREFIX = 'wt:';
const DK_PREFIX = 'dk:';

function isValidDockerId(dockerKind: DockerItemKind, id: string): boolean {
  switch (dockerKind) {
    case 'image':
    case 'container':
      return DOCKER_ID_RE.test(id);
    case 'volume':
      return DOCKER_VOLUME_NAME_RE.test(id);
    case 'action':
      return (DOCKER_ACTION_IDS as readonly string[]).includes(id);
  }
}

/** Returns the parsed id, or null when the string is not a well-formed ItemId. */
export function parseItemId(value: string): ParsedItemId | null {
  if (typeof value !== 'string' || value.length > ITEM_ID_MAX) return null;
  if (value.startsWith(WT_PREFIX)) {
    const path = value.slice(WT_PREFIX.length);
    if (!path.startsWith('/') || path.includes('\0')) return null;
    return { kind: 'worktree', path };
  }
  if (value.startsWith(DK_PREFIX)) {
    const rest = value.slice(DK_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep < 0) return null;
    const kind = DockerItemKindSchema.safeParse(rest.slice(0, sep));
    if (!kind.success) return null;
    const id = rest.slice(sep + 1);
    if (!isValidDockerId(kind.data, id)) return null;
    return { kind: 'docker', dockerKind: kind.data, id };
  }
  return null;
}

export function isItemId(value: unknown): value is string {
  return typeof value === 'string' && parseItemId(value) !== null;
}

/** ItemId is wt:<realpath> or dk:<image|container|volume|action>:<id>. */
export const ItemIdSchema = z
  .string()
  .max(ITEM_ID_MAX)
  .refine((v) => parseItemId(v) !== null, { message: 'invalid item id' });
export type ItemId = z.infer<typeof ItemIdSchema>;

/** Throws when the result would not be a valid ItemId. */
export function makeWorktreeId(realpath: string): ItemId {
  return assertItemId(`${WT_PREFIX}${realpath}`);
}

export function makeDockerId(dockerKind: DockerItemKind, id: string): ItemId {
  return assertItemId(`${DK_PREFIX}${dockerKind}:${id}`);
}

function assertItemId(value: string): ItemId {
  if (parseItemId(value) === null) throw new Error('invalid item id');
  return value;
}
