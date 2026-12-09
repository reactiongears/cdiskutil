import { resolve } from 'node:path';

const root = import.meta.dirname;

/** Cross-layer import aliases, mirrored by `paths` in tsconfig.node.json / tsconfig.web.json. */
export const aliases = {
  '@shared': resolve(root, 'src/shared'),
  '@lib': resolve(root, 'src/lib'),
  '@node': resolve(root, 'src/node'),
} as const;
