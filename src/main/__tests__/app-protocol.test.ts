import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_ENTRY_URL,
  APP_SCHEME_PRIVILEGES,
  createAppProtocolHandler,
  registerAppSchemePrivileges,
  RENDERER_CSP,
  resolveBundlePath,
} from '../app-protocol';

const EXACT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

let root: string;
let bundle: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-app-protocol-')));
  bundle = path.join(root, 'bundle');
  await mkdir(path.join(bundle, 'assets'), { recursive: true });
  await mkdir(path.join(root, 'outside'));
  await writeFile(path.join(bundle, 'index.html'), '<!doctype html><title>t</title>');
  await writeFile(path.join(bundle, 'assets', 'app.js'), 'export {};');
  await writeFile(path.join(root, 'secret.txt'), 'secret');
  await writeFile(path.join(root, 'outside', 'secret.txt'), 'secret');
  await symlink(path.join(root, 'secret.txt'), path.join(bundle, 'link.txt'));
  await symlink(path.join(root, 'outside'), path.join(bundle, 'linkdir'));
  await symlink(path.join(bundle, 'assets', 'app.js'), path.join(bundle, 'inner-link.js'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('scheme registration', () => {
  it('registers app as standard + secure and never bypassCSP', () => {
    let registered: unknown;
    registerAppSchemePrivileges({
      registerSchemesAsPrivileged: (s: unknown) => (registered = s),
    } as never);
    expect(registered).toEqual([{ scheme: 'app', privileges: { ...APP_SCHEME_PRIVILEGES } }]);
    const [entry] = registered as { privileges: Record<string, unknown> }[];
    expect(entry?.privileges['standard']).toBe(true);
    expect(entry?.privileges['secure']).toBe(true);
    expect(entry?.privileges).not.toHaveProperty('bypassCSP');
  });

  it('uses the exact spec CSP string', () => {
    expect(RENDERER_CSP).toBe(EXACT_CSP);
    expect(RENDERER_CSP).toContain("base-uri 'none'");
    expect(RENDERER_CSP).toContain("form-action 'none'");
  });
});

describe('resolveBundlePath', () => {
  it('serves files inside the bundle', async () => {
    expect(await resolveBundlePath(bundle, '/')).toBe(path.join(bundle, 'index.html'));
    expect(await resolveBundlePath(bundle, '/index.html')).toBe(path.join(bundle, 'index.html'));
    expect(await resolveBundlePath(bundle, '/assets/app.js')).toBe(
      path.join(bundle, 'assets', 'app.js'),
    );
    expect(await resolveBundlePath(bundle, '/assets/%61pp.js')).toBe(
      path.join(bundle, 'assets', 'app.js'),
    );
    expect(await resolveBundlePath(bundle, '/inner-link.js')).toBe(
      path.join(bundle, 'assets', 'app.js'),
    );
  });

  it.each([
    ['..', '/../secret.txt'],
    ['nested ..', '/assets/../../secret.txt'],
    ['.', '/./index.html'],
    ['%2e%2e/', '/%2e%2e/secret.txt'],
    ['%2E%2E upper case', '/%2E%2E/secret.txt'],
    ['.%2e mixed', '/.%2e/secret.txt'],
    ['encoded slash', '/..%2fsecret.txt'],
    ['encoded slash upper case', '/assets/..%2F..%2Fsecret.txt'],
    ['encoded backslash', '/..%5csecret.txt'],
    ['absolute path via encoded slash', '/%2Fetc%2Fpasswd'],
    ['absolute path via double slash', '//etc/passwd'],
    ['absolute filesystem path as input', `${root}/secret.txt`.replace(/^\//, '//')],
    ['no leading slash', 'etc/passwd'],
    ['NUL byte', '/index.html%00.js'],
    ['malformed escape', '/%E0%A4%A'],
    ['symlink to a file outside the bundle', '/link.txt'],
    ['symlinked dir outside the bundle', '/linkdir/secret.txt'],
    ['directory', '/assets'],
    ['trailing slash', '/assets/'],
    ['missing file', '/nope.js'],
  ])('refuses %s', async (_name, raw) => {
    expect(await resolveBundlePath(bundle, raw)).toBeNull();
  });
});

describe('app:// handler', () => {
  it('serves the entry with the exact CSP header', async () => {
    const handler = createAppProtocolHandler(bundle);
    const res = await handler(new Request(APP_ENTRY_URL));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe(EXACT_CSP);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toContain('<title>t</title>');
  });

  it('serves assets with a JS MIME type and the CSP', async () => {
    const res = await createAppProtocolHandler(bundle)(new Request('app://bundle/assets/app.js'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toBe(EXACT_CSP);
  });

  it.each([
    'app://bundle/%2e%2e/secret.txt',
    'app://bundle/..%2fsecret.txt',
    'app://bundle/assets/..%2F..%2Fsecret.txt',
    'app://bundle/%2Fetc%2Fpasswd',
    'app://bundle/link.txt',
    'app://bundle/linkdir/secret.txt',
    'app://other/index.html',
    'file:///etc/passwd',
  ])('returns 404 (with CSP) for %s', async (url) => {
    const res = await createAppProtocolHandler(bundle)(new Request(url));
    expect(res.status).toBe(404);
    expect(res.headers.get('content-security-policy')).toBe(EXACT_CSP);
  });

  it('rejects methods other than GET and HEAD', async () => {
    const res = await createAppProtocolHandler(bundle)(
      new Request(APP_ENTRY_URL, { method: 'POST', body: 'x' }),
    );
    expect(res.status).toBe(405);
  });
});
