// Local ESLint rule enforcing the CDU import allow-matrix (impl plan section 1, CDU001).
//
// Every file under src/ belongs to a layer. A module specifier is classified as
// node (builtin), electron, an internal layer (relative path or @alias), or a third-party package.
// The matrix below lists what each layer may import. Same-layer imports are always allowed.
//
// Extra rules sit on top of the matrix (CDU001, CDU017):
//   1. Only src/main/utility/entries.ts may import src/utility/** (via ?modulePath).
//   2. Nothing outside src/main/cleanup/** may import the mutation gate modules
//      (exec-mutating*, run-mutating*, *permit*) inside src/main/cleanup/**, except that
//      src/main/plan/confirmation.ts may import registerGrant from execution-permit.
//   3. execution-permit is imported by name only (no namespace, default, dynamic or
//      re-export): createExecutionPermit only in src/main/cleanup/executor.ts, registerGrant
//      only in src/main/plan/confirmation.ts.
//   4. src/node/exec/exec-core is imported only by run-command.ts, tool-locator.ts and
//      src/main/cleanup/run-mutating.ts.
//   5. node:child_process is imported (or loaded via getBuiltinModule / createRequire) only
//      by src/node/exec/exec-core.ts.
//   6. src/main/chat/** and src/main/summary/** never import src/main/cleanup/** or
//      src/main/plan/confirmation.ts.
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
const PERMIT_MODULE = 'src/main/cleanup/execution-permit';
const EXECUTOR_FILE = 'src/main/cleanup/executor';
const CONFIRMATION_FILE = 'src/main/plan/confirmation';
const PERMIT_NAME_OWNERS = {
  createExecutionPermit: EXECUTOR_FILE,
  registerGrant: CONFIRMATION_FILE,
};
const EXEC_CORE = 'src/node/exec/exec-core';
const EXEC_CORE_IMPORTERS = [
  'src/node/exec/run-command',
  'src/node/tool-locator',
  'src/main/cleanup/run-mutating',
];
const CHILD_PROCESS = new Set(['node:child_process', 'child_process']);
const AGENT_DIRS = ['src/main/chat/', 'src/main/summary/'];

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

function stripExt(relPath) {
  return relPath.replace(/\.[cm]?[jt]sx?$/, '');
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
      permitByName:
        'Import execution-permit by name only (no namespace, default, dynamic import or re-export): "{{specifier}}".',
      permitName: '{{name}} may only be imported by {{owner}}.ts ("{{specifier}}").',
      execCoreGate:
        'Only run-command.ts, tool-locator.ts and src/main/cleanup/run-mutating.ts may import exec-core ("{{specifier}}").',
      childProcess:
        'Only src/node/exec/exec-core.ts may use node:child_process; use runRead / runMutating ("{{specifier}}").',
      agentNoCleanup:
        'src/main/chat/** and src/main/summary/** must not import src/main/cleanup/** or src/main/plan/confirmation.ts ("{{specifier}}").',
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

    const relNoExt = stripExt(rel);

    /**
     * info.names: imported binding names (null = unknown: namespace, default, dynamic,
     * require, export-all). info.reexport: an `export ... from`. info.typeOnly: `import type`.
     */
    function check(node, specifier, info = { names: null, reexport: false, typeOnly: false }) {
      if (typeof specifier !== 'string') return;
      const target = classify(specifier, fileDir, cwd);
      const report = (messageId, data = {}) =>
        context.report({ node, messageId, data: { specifier, ...data } });

      if (target.kind === 'node' && CHILD_PROCESS.has(specifier.split('?')[0])) {
        if (relNoExt !== EXEC_CORE) return report('childProcess');
      }

      if (target.kind === 'internal') {
        const targetNoExt = stripExt(target.rel);
        if (
          AGENT_DIRS.some((d) => rel.startsWith(d)) &&
          (target.rel.startsWith(CLEANUP_DIR) || targetNoExt === CONFIRMATION_FILE)
        ) {
          return report('agentNoCleanup');
        }
        if (targetNoExt === EXEC_CORE && relNoExt !== EXEC_CORE) {
          if (!EXEC_CORE_IMPORTERS.includes(relNoExt)) return report('execCoreGate');
        }
        if (targetNoExt === PERMIT_MODULE) {
          if (!rel.startsWith(CLEANUP_DIR) && relNoExt !== CONFIRMATION_FILE) {
            return report('cleanupGate');
          }
          if (info.reexport || (info.names === null && !info.typeOnly)) {
            return report('permitByName');
          }
          for (const name of info.names ?? []) {
            const owner = Object.hasOwn(PERMIT_NAME_OWNERS, name) ? PERMIT_NAME_OWNERS[name] : null;
            if (owner !== null && owner !== relNoExt) {
              return report('permitName', { name, owner });
            }
            if (relNoExt === CONFIRMATION_FILE && name !== 'registerGrant') {
              return report('permitName', { name, owner: 'src/main/cleanup/**' });
            }
          }
        }
        // Mutation gate: path-keyed, independent of the layer matrix.
        else if (target.rel.startsWith(CLEANUP_DIR) && !rel.startsWith(CLEANUP_DIR)) {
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
      ImportDeclaration: (node) => {
        const declType = node.importKind === 'type';
        let names = [];
        for (const s of node.specifiers) {
          if (s.type !== 'ImportSpecifier') {
            names = null;
            break;
          }
          if (declType || s.importKind === 'type') continue;
          names.push(s.imported.type === 'Identifier' ? s.imported.name : s.imported.value);
        }
        check(node.source, node.source.value, { names, reexport: false, typeOnly: declType });
      },
      ExportAllDeclaration: (node) =>
        check(node.source, node.source.value, { names: null, reexport: true, typeOnly: false }),
      ExportNamedDeclaration: (node) => {
        if (node.source) {
          const names = node.specifiers.map((s) =>
            s.local.type === 'Identifier' ? s.local.name : s.local.value,
          );
          check(node.source, node.source.value, { names, reexport: true, typeOnly: false });
        }
      },
      ImportExpression: (node) => {
        if (node.source.type === 'Literal') check(node.source, node.source.value);
      },
      TSImportEqualsDeclaration: (node) => {
        const ref = node.moduleReference;
        if (ref.type === 'TSExternalModuleReference' && ref.expression.type === 'Literal') {
          check(ref.expression, ref.expression.value);
        }
      },
      CallExpression: (node) => {
        const arg = node.arguments[0];
        if (node.arguments.length !== 1 || arg.type !== 'Literal') return;
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          check(arg, arg.value);
        } else if (
          typeof arg.value === 'string' &&
          CHILD_PROCESS.has(arg.value) &&
          relNoExt !== EXEC_CORE
        ) {
          // process.getBuiltinModule('node:child_process'), createRequire(...)('child_process').
          context.report({ node: arg, messageId: 'childProcess', data: { specifier: arg.value } });
        }
      },
    };
  },
};

export default {
  meta: { name: 'cdu-boundaries' },
  rules: { 'import-boundaries': rule },
};
