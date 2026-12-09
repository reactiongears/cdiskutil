// Local ESLint rule enforcing the CDU import allow-matrix (impl plan section 1, CDU001).
//
// Every file under src/ belongs to a layer. A module specifier is classified as
// node (builtin), electron, an internal layer (relative path or @alias), or a third-party package.
// The matrix below lists what each layer may import. Same-layer imports are always allowed.
//
// Two extra rules sit on top of the matrix:
//   1. Only src/main/utility/entries.ts may import src/utility/** (via ?modulePath).
//   2. Nothing outside src/main/cleanup/** may import the mutation gate modules
//      (exec-mutating*, run-mutating*, *permit*) inside src/main/cleanup/**.
import { builtinModules } from 'node:module';
import path from 'node:path';

const NODE_BUILTINS = new Set(builtinModules);

/** Allowed targets per layer. `node` = Node builtins, `electron` = the electron package. */
const MATRIX = {
  shared: { layers: ['shared'] },
  lib: { layers: ['shared', 'lib'] },
  node: { layers: ['shared', 'lib', 'node'], node: true },
  main: { layers: ['shared', 'lib', 'node', 'main'], node: true, electron: true },
  scanner: { layers: ['shared', 'lib', 'node', 'scanner'], node: true },
  'agent-host': { layers: ['shared', 'lib', 'node', 'agent-host'], node: true },
  utility: { layers: ['shared', 'lib', 'node', 'utility'], node: true },
  renderer: { layers: ['shared', 'lib', 'renderer'] },
  // preload: electron + src/shared/contracts only (checked specially below).
  preload: { layers: ['preload'], electron: true, contractsOnly: true },
};

const UTILITY_LAYERS = ['scanner', 'agent-host', 'utility'];
const ENTRIES_FILE = 'src/main/utility/entries.ts';
const CLEANUP_DIR = 'src/main/cleanup/';
const GATE_MODULE_RE = /^(exec-mutating|run-mutating)|permit/;

/** Maps an @alias prefix to the src folder it stands for. */
const ALIASES = {
  '@shared': 'src/shared',
  '@lib': 'src/lib',
  '@node': 'src/node',
};

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** Layer of a repo-relative posix path, or null when the path is outside the matrix (tests, config). */
export function layerOf(relPath) {
  if (!relPath.startsWith('src/')) return null;
  const [, top, sub] = relPath.split('/');
  switch (top) {
    case 'shared':
    case 'lib':
    case 'node':
    case 'main':
    case 'preload':
    case 'renderer':
      return top;
    case 'utility':
      if (sub === 'scanner' || sub === 'agent-host') return sub;
      return 'utility';
    default:
      return null;
  }
}

function isTestFile(relPath) {
  return /(^|\/)__tests__\//.test(relPath) || /\.test\.[cm]?[jt]sx?$/.test(relPath);
}

/** Classifies a specifier relative to the importing file. */
function classify(specifier, fileDir, cwd) {
  const bare = specifier.split('?')[0];
  if (bare.startsWith('node:') || NODE_BUILTINS.has(bare.split('/')[0])) return { kind: 'node' };
  if (bare === 'electron' || bare.startsWith('electron/')) return { kind: 'electron' };

  let rel = null;
  if (bare.startsWith('.')) {
    rel = toPosix(path.relative(cwd, path.resolve(fileDir, bare)));
  } else if (bare.startsWith('src/')) {
    rel = bare;
  } else {
    const alias = Object.keys(ALIASES).find((a) => bare === a || bare.startsWith(`${a}/`));
    if (alias) rel = ALIASES[alias] + bare.slice(alias.length);
  }
  if (rel === null) return { kind: 'package' };
  if (rel.startsWith('..')) return { kind: 'outside' };
  return { kind: 'internal', rel, layer: layerOf(rel) };
}

function isContracts(rel) {
  return rel === 'src/shared/contracts' || rel.startsWith('src/shared/contracts/');
}

function describe(target) {
  if (target.kind === 'internal')
    return `src/${target.rel.split('/')[1]}${target.layer ? ` (${target.layer})` : ''}`;
  return target.kind;
}

const rule = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      forbidden:
        '{{from}} must not import {{to}} ("{{specifier}}"). See the import allow-matrix in eslint.config.js.',
      entriesOnly: 'Only src/main/utility/entries.ts may import src/utility/** ("{{specifier}}").',
      cleanupGate:
        'Only files under src/main/cleanup/** may import the mutation gate module "{{specifier}}".',
    },
  },
  create(context) {
    const cwd = context.cwd;
    const filename = context.filename;
    const rel = toPosix(path.relative(cwd, filename));
    const fromLayer = layerOf(rel);
    if (fromLayer === null || isTestFile(rel)) return {};
    const fileDir = path.dirname(filename);
    const allowed = MATRIX[fromLayer];

    function check(node, specifier) {
      if (typeof specifier !== 'string') return;
      const target = classify(specifier, fileDir, cwd);
      const report = (messageId, data = {}) =>
        context.report({ node, messageId, data: { specifier, ...data } });

      if (target.kind === 'internal') {
        // Mutation gate: path-keyed, independent of the layer matrix.
        if (target.rel.startsWith(CLEANUP_DIR) && !rel.startsWith(CLEANUP_DIR)) {
          const base = path.posix.basename(target.rel).replace(/\.[cm]?[jt]sx?$/, '');
          if (GATE_MODULE_RE.test(base)) return report('cleanupGate');
        }
        // utility/** is reachable only from the entries file (and from inside utility itself).
        if (target.layer && UTILITY_LAYERS.includes(target.layer)) {
          if (!UTILITY_LAYERS.includes(fromLayer) && rel !== ENTRIES_FILE) {
            return report('entriesOnly');
          }
        }
      }

      const from = fromLayer;
      const fail = () => report('forbidden', { from, to: describe(target) });

      switch (target.kind) {
        case 'node':
          if (!allowed.node) fail();
          return;
        case 'electron':
          if (!allowed.electron) fail();
          return;
        case 'package':
          if (allowed.contractsOnly) fail();
          return;
        case 'outside':
          return;
        case 'internal': {
          if (target.layer === null) return fail();
          if (target.layer === fromLayer) return;
          if (rel === ENTRIES_FILE && UTILITY_LAYERS.includes(target.layer)) return;
          if (allowed.contractsOnly) {
            if (target.layer === 'shared' && isContracts(target.rel)) return;
            return fail();
          }
          if (!allowed.layers.includes(target.layer)) fail();
          return;
        }
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source, node.source.value),
      ExportAllDeclaration: (node) => check(node.source, node.source.value),
      ExportNamedDeclaration: (node) => {
        if (node.source) check(node.source, node.source.value);
      },
      ImportExpression: (node) => {
        if (node.source.type === 'Literal') check(node.source, node.source.value);
      },
      CallExpression: (node) => {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          node.arguments.length === 1 &&
          node.arguments[0].type === 'Literal'
        ) {
          check(node.arguments[0], node.arguments[0].value);
        }
      },
    };
  },
};

export default {
  meta: { name: 'cdu-boundaries' },
  rules: { 'import-boundaries': rule },
};
