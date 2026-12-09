import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CustomScheme, Protocol } from 'electron';

// The renderer is served from app://bundle/ (spec 5.4). The scheme is standard + secure so the page
// gets a real tuple origin and a secure context; it is never bypassCSP, so the CSP header below
// always applies. Only files whose realpath stays inside the renderer bundle dir are served.

export const APP_SCHEME = 'app';
export const APP_HOST = 'bundle';
/** Origin parts of the renderer page. new URL().origin is 'null' for custom schemes, so compare these. */
export const APP_ORIGIN = { protocol: `${APP_SCHEME}:`, host: APP_HOST } as const;
export const APP_ENTRY_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;

/** Exact CSP from spec 5.4. Sent on every app:// response. */
export const RENDERER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

export const APP_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  codeCache: true,
} as const satisfies NonNullable<CustomScheme['privileges']>;

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/** Must run before app 'ready'. */
export function registerAppSchemePrivileges(
  protocol: Pick<Protocol, 'registerSchemesAsPrivileged'>,
) {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { ...APP_SCHEME_PRIVILEGES } },
  ]);
}

/** True when `child` is strictly inside `root` (both absolute, normalized). */
function isInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Maps a raw (still percent-encoded) URL pathname to a file inside the bundle, or null.
 * Each segment is percent-decoded on its own so an encoded '/', '\' or NUL cannot form a new
 * segment, and a decoded '.' or '..' (e.g. %2e%2e) is refused rather than resolved.
 * The final realpath must stay inside the bundle's realpath (defeats symlinks).
 */
export async function resolveBundlePath(
  bundleDir: string,
  rawPathname: string,
): Promise<string | null> {
  if (!rawPathname.startsWith('/')) return null;
  const rawSegments = rawPathname === '/' ? ['index.html'] : rawPathname.slice(1).split('/');
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (/[/\\\0]/.test(segment)) return null;
    segments.push(segment);
  }

  const root = path.resolve(bundleDir);
  const candidate = path.resolve(root, ...segments);
  if (!isInside(root, candidate)) return null;

  try {
    const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
    if (!isInside(realRoot, realCandidate)) return null;
    if (!(await stat(realCandidate)).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function respond(status: number, body: Uint8Array | null, contentType: string): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': contentType,
      'content-security-policy': RENDERER_CSP,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

/** Request handler for protocol.handle('app', …). Exported for tests. */
export function createAppProtocolHandler(bundleDir: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return respond(405, null, 'text/plain; charset=utf-8');
    }
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return respond(400, null, 'text/plain; charset=utf-8');
    }
    if (
      url.protocol !== APP_ORIGIN.protocol ||
      url.host !== APP_ORIGIN.host ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return respond(404, null, 'text/plain; charset=utf-8');
    }
    const filePath = await resolveBundlePath(bundleDir, url.pathname);
    if (filePath === null) return respond(404, null, 'text/plain; charset=utf-8');

    const type = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    try {
      const body = request.method === 'HEAD' ? null : new Uint8Array(await readFile(filePath));
      return respond(200, body, type);
    } catch {
      return respond(404, null, 'text/plain; charset=utf-8');
    }
  };
}

/** Must run after app 'ready'. */
export function registerAppProtocol(protocol: Pick<Protocol, 'handle'>, bundleDir: string) {
  protocol.handle(APP_SCHEME, createAppProtocolHandler(bundleDir));
}
