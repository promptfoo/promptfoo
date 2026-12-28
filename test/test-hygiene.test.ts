import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type CallExpression, type Expression, type Node, visitorKeys } from 'oxc-parser';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  compareDiagnostics,
  createDiagnostic,
  createHygieneFile,
  formatDiagnostic,
  type HygieneDiagnostic,
  type HygieneFile,
  type HygieneScanSummary,
  scanHygieneFiles,
  sortDiagnostics,
} from './hygiene/engine';
import { createTempDir, removeTempDir } from './util/utils';

type TestControlKind = 'only' | 'skip' | 'skipIf';

type TestControlUsage = HygieneDiagnostic & {
  expression: string;
  kind: TestControlKind;
  fullLineText: string;
  trimmedLineText: string;
};

type AllowedSkip = {
  file: string;
  kind: Exclude<TestControlKind, 'only'>;
  linePattern: RegExp;
  reason: string;
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(repoRoot, 'test');
const biomeConfigPath = path.join(repoRoot, 'biome.jsonc');
const thisFile = fileURLToPath(import.meta.url);
const testApiNames = new Set(['describe', 'it', 'suite', 'test']);
const collectionApiNames = new Set(['describe', 'suite']);
const directProcessEnvMutationPluginPath = './tools/biome/no-direct-process-env-mutation.grit';
const directProcessEnvMutationPluginIncludes = [
  '*.js',
  '*.jsx',
  '*.ts',
  '*.tsx',
  '*.mjs',
  '*.cjs',
  '**/*.js',
  '**/*.jsx',
  '**/*.ts',
  '**/*.tsx',
  '**/*.mjs',
  '**/*.cjs',
];

const allowedSkippedTests: AllowedSkip[] = [
  {
    file: 'integration/library-exports.integration.test.ts',
    kind: 'skip',
    linePattern: /buildExists \? describe : describe\.skip/,
    reason: 'requires built dist artifacts when this integration file runs outside build jobs',
  },
  {
    file: 'globalConfig/permissions.test.ts',
    kind: 'skipIf',
    linePattern: /^describe\.skipIf\(process\.platform === 'win32'\)\('POSIX credential targets'/,
    reason: 'Symlink and filesystem FIFO protection exercises the POSIX credential writer',
  },
  {
    file: 'providers/claude-agent-sdk.test.ts',
    kind: 'skipIf',
    linePattern: /^describe\.skipIf\(process\.platform === 'win32'\)\('bundled Bash permissions'/,
    reason: 'The bundled CLI runs Bash commands with /bin/bash and an isolated Unix PATH',
  },
  {
    file: 'providers/openai-codex-sdk.e2e.test.ts',
    kind: 'skip',
    linePattern: /hasApiKey && hasSdk \? describe : describe\.skip/,
    reason: 'E2E coverage requires an API key and optional Codex SDK dependency',
  },
  {
    file: 'smoke/regression-0120.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(!isGoAvailable\(\)\)\('loads and executes Go provider'/,
    reason: 'Go smoke coverage requires the Go toolchain',
  },
  {
    file: 'smoke/regression-0120.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(!isRubyAvailable\(\)\)\('loads and executes Ruby provider'/,
    reason: 'Ruby smoke coverage requires the Ruby toolchain',
  },
  {
    file: 'smoke/sigterm-eval.test.ts',
    kind: 'skipIf',
    linePattern: /^describe\.skipIf\(process\.platform === 'win32'\)\('SIGTERM during an eval'/,
    reason: 'Windows has no POSIX signals, so SIGTERM ends the child without running handlers',
  },
  {
    file: 'providers/google/util.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'matchers/rubric-load-prompt.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'util/file.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'util/fileReference.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'util/functions/loadFunction.test.ts',
    kind: 'skipIf',
    linePattern: /^describe\.skipIf\(process\.platform === 'win32'\)\('loadCallbackFromFileUrl'/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'providers/rubyCompletion.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason:
      'NTFS cannot create selector-like colon filenames, so this regression runs only on POSIX',
  },
  {
    file: 'smoke/extension-hooks.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(!PYTHON_PATH\)\($/,
    reason: 'Python extension-hook smoke coverage requires an available Python interpreter',
  },
  {
    file: 'redteam/plugins/codingAgent.test.ts',
    kind: 'skipIf',
    linePattern: /^it\.skipIf\(process\.platform === 'win32'\)\($/,
    reason: 'Host-side unreadable-file sandbox coverage depends on Unix permissions',
  },
  {
    file: 'examples/integrationLangchain.test.ts',
    kind: 'skip',
    linePattern: /const itPy = PYTHON_PATH \? it : it\.skip;/,
    reason: 'LangChain example subprocess coverage requires an available Python interpreter',
  },
];

const legacyHoistedPersistentMockFiles = new Set<string>();

const legacyDirectProcessEnvMutationFiles = new Set<string>();

const legacySleepPromiseFiles = new Set<string>([
  // Pace SIGINTs to a spawned CLI subprocess.
  'smoke/resume.test.ts',
]);

const legacyModuleScopePersistentMockFiles = new Set<string>(['providers/google/live.test.ts']);

const hoistedMockPattern = /\bvi\.hoisted\s*\(/;
const persistentMockMethods = [
  'mockImplementation',
  'mockRejectedValue',
  'mockResolvedValue',
  'mockReturnValue',
] as const;
const persistentMockMethodNames = new Set<string>(persistentMockMethods);
const persistentMockImplementationPattern = new RegExp(
  `\\.(?:${persistentMockMethods.join('|')})\\s*\\(`,
);
const mockImplementationResetPattern = /(?:\.mockReset\s*\(|\bvi\.resetAllMocks\s*\()/;
const processEnvSnapshotIdentifierPattern = /^original[A-Za-z0-9_]*$/i;

function forEachChild(node: Node, callback: (child: Node) => void): void {
  const properties = node as unknown as Record<string, unknown>;

  for (const key of visitorKeys[node.type] ?? []) {
    const children = properties[key];
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child) {
          callback(child as Node);
        }
      }
    } else if (children) {
      callback(children as Node);
    }
  }
}

// Boundaries beyond which a synchronous module-load traversal must not pass.
// Constructors are included because they only run when the class is
// instantiated. Class static blocks are NOT included: they execute when the
// class declaration is evaluated (i.e. at module load), so mock setters
// inside them DO leak across tests if not reset.
function isFunctionLikeNode(node: Node): boolean {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'MethodDefinition' ||
    node.type === 'TSAbstractMethodDefinition'
  );
}

function isViCall(node: CallExpression, method: string): boolean {
  return (
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'vi' &&
    node.callee.property.type === 'Identifier' &&
    node.callee.property.name === method
  );
}

function findCollectionCallback(
  node: CallExpression,
  factories: Map<string, Node>,
): Node | undefined {
  if (isViCall(node, 'hoisted')) {
    const factory = node.arguments[0];
    return factory?.type === 'Identifier' ? factories.get(factory.name) : factory;
  }
  return hasTestApiBase(node.callee, collectionApiNames) ? node.arguments.at(-1) : undefined;
}

function isPersistentMockSetter(node: Node): boolean {
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property.type === 'Identifier' &&
    persistentMockMethodNames.has(node.callee.property.name)
  );
}

// A vi.mock factory runs at module load; other function bodies are deferred.
function findPersistentMockSetter(
  nodes: readonly Node[],
  opts: { enterRootFunction?: boolean } = {},
): Node | undefined {
  let found: Node | undefined;
  function visit(current: Node, isRoot: boolean) {
    if (found || (isFunctionLikeNode(current) && !(isRoot && opts.enterRootFunction))) {
      return;
    }
    if (isPersistentMockSetter(current)) {
      found = current;
      return;
    }
    forEachChild(current, (child) => visit(child, false));
  }
  for (const node of nodes) {
    visit(node, true);
    if (found) {
      break;
    }
  }
  return found;
}

function isSleepNewExpression(node: Node): boolean {
  if (
    node.type !== 'NewExpression' ||
    node.callee.type !== 'Identifier' ||
    node.callee.name !== 'Promise' ||
    node.arguments.length === 0
  ) {
    return false;
  }
  const executor = node.arguments[0];
  if (executor.type !== 'ArrowFunctionExpression' && executor.type !== 'FunctionExpression') {
    return false;
  }
  if (executor.params.length === 0 || !executor.body) {
    return false;
  }
  const parameter = executor.params[0];
  const first = parameter.type === 'AssignmentPattern' ? parameter.left : parameter;
  if (first.type !== 'Identifier') {
    return false;
  }
  const resolveName = first.name;
  let inner = false;
  function visit(node: Node) {
    if (inner) {
      return;
    }
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'setTimeout' &&
      node.arguments.length >= 1 &&
      node.arguments[0].type === 'Identifier' &&
      node.arguments[0].name === resolveName
    ) {
      inner = true;
      return;
    }
    forEachChild(node, visit);
  }
  visit(executor.body);
  return inner;
}

function findModuleMockFactories(statements: Node[]): Map<string, Node> {
  const factories = new Map<string, Node>();

  for (const statement of statements) {
    const stmt =
      (statement.type === 'ExportNamedDeclaration' ||
        statement.type === 'ExportDefaultDeclaration') &&
      statement.declaration
        ? statement.declaration
        : statement;
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (
          decl.id.type === 'Identifier' &&
          decl.init &&
          (decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression')
        ) {
          factories.set(decl.id.name, decl.init);
        }
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      factories.set(stmt.id.name, stmt);
    }
  }

  return factories;
}

function findModuleScopePersistentSetter(
  statement: Node,
  factories: Map<string, Node>,
): Node | undefined {
  if (statement.type === 'ExpressionStatement') {
    const expression =
      statement.expression.type === 'ChainExpression'
        ? statement.expression.expression
        : statement.expression;
    if (expression.type !== 'CallExpression' || !isViCall(expression, 'mock')) {
      return findPersistentMockSetter([expression]);
    }
    const factory = expression.arguments[1];
    if (!factory) {
      return undefined;
    }
    const resolvedFactory =
      factory.type === 'Identifier' ? (factories.get(factory.name) ?? factory) : factory;
    return findPersistentMockSetter([resolvedFactory], { enterRootFunction: true });
  }

  if (statement.type === 'VariableDeclaration') {
    return findPersistentMockSetter(
      statement.declarations.flatMap((declaration) => (declaration.init ? [declaration.init] : [])),
    );
  }

  if (statement.type === 'ClassDeclaration') {
    return findPersistentMockSetter(
      statement.body.body.filter((member) => member.type === 'StaticBlock'),
    );
  }
  return undefined;
}

// A reset must execute before each test, not merely appear in a comment,
// deferred callback, conditional branch, or afterEach hook. Only direct calls
// count; per-mock resets and restoreAllMocks do not reset every vi.fn().
function hasEarlyExit(node: Node): boolean {
  if (isFunctionLikeNode(node)) {
    return false;
  }
  if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') {
    return true;
  }
  let found = false;
  forEachChild(node, (child) => {
    found ||= hasEarlyExit(child);
  });
  return found;
}

function callbackResetsAllMocks(callback: Node): boolean {
  if (
    (callback.type !== 'ArrowFunctionExpression' && callback.type !== 'FunctionExpression') ||
    (callback.type === 'FunctionExpression' && callback.generator) ||
    !callback.body
  ) {
    return false;
  }
  const statements = callback.body.type === 'BlockStatement' ? callback.body.body : [callback.body];
  for (const statement of statements) {
    const expression =
      statement.type === 'ExpressionStatement'
        ? statement.expression
        : statement.type === 'ReturnStatement'
          ? statement.argument
          : statement;
    const call = expression?.type === 'AwaitExpression' ? expression.argument : expression;
    if (call?.type === 'CallExpression' && isViCall(call, 'resetAllMocks')) {
      return true;
    }
    // A return in a branch can bypass a later direct reset.
    if (hasEarlyExit(statement)) {
      break;
    }
  }
  return false;
}

type MockResetScope = {
  hasReset: boolean;
  hasTests: boolean;
  children: MockResetScope[];
};

function hasBeforeEachMockReset(program: Node): boolean {
  const root: MockResetScope = { hasReset: false, hasTests: false, children: [] };
  let foundReset = false;

  function visitCall(
    node: CallExpression,
    scope: MockResetScope,
    registersUnconditionally: boolean,
  ) {
    const testCallee =
      node.callee.type === 'TaggedTemplateExpression' ? node.callee.tag : node.callee;
    if (node.callee.type === 'Identifier' && node.callee.name === 'beforeEach') {
      const callback = node.arguments[0];
      if (registersUnconditionally && callback && callbackResetsAllMocks(callback)) {
        scope.hasReset = true;
        foundReset = true;
      }
    }
    if (hasTestApiBase(testCallee, collectionApiNames)) {
      const callback = node.arguments.at(-1);
      if (
        (callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression') &&
        callback.body
      ) {
        const child: MockResetScope = { hasReset: false, hasTests: false, children: [] };
        scope.children.push(child);
        visit(callback.body, child);
      } else if (node.arguments.length >= 2) {
        // A named/deferred suite callback may register tests we cannot inspect.
        scope.hasTests = true;
      }
    } else if (hasTestApiBase(testCallee)) {
      scope.hasTests = true;
    }
  }

  function visit(node: Node, scope: MockResetScope, registersUnconditionally = true) {
    if (isFunctionLikeNode(node)) {
      return;
    }
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      let unconditional = registersUnconditionally;
      for (const statement of node.body) {
        visit(statement, scope, unconditional);
        if (statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') {
          break;
        }
        if (hasEarlyExit(statement)) {
          unconditional = false;
        }
      }
      return;
    }
    if (node.type === 'CallExpression') {
      visitCall(node, scope, registersUnconditionally);
    }
    const childrenRegisterUnconditionally =
      registersUnconditionally &&
      (node.type === 'ExpressionStatement' || node.type === 'CallExpression');
    forEachChild(node, (child) => visit(child, scope, childrenRegisterUnconditionally));
  }

  function allTestScopesReset(scope: MockResetScope, inheritedReset = false): boolean {
    const hasReset = inheritedReset || scope.hasReset;
    return (
      (!scope.hasTests || hasReset) &&
      scope.children.every((child) => allTestScopesReset(child, hasReset))
    );
  }

  visit(program, root);
  return foundReset && allTestScopesReset(root);
}

function findModuleScopePersistentMockWithoutReset(file: HygieneFile): Node | undefined {
  const statements = file.sourceFile.body.map((statement) =>
    (statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration') &&
    statement.declaration
      ? statement.declaration
      : statement,
  );
  const factories = findModuleMockFactories(statements);
  for (const statement of statements) {
    const found = findModuleScopePersistentSetter(statement, factories);
    if (found) {
      return hasBeforeEachMockReset(file.sourceFile) ? undefined : found;
    }
  }
  return undefined;
}

function isEnvStringLiteral(node: Node): boolean {
  return (
    (node.type === 'Literal' && node.value === 'env') ||
    (node.type === 'TemplateLiteral' &&
      node.expressions.length === 0 &&
      node.quasis[0]?.value.cooked === 'env')
  );
}

function isProcessEnvExpression(node: Node): boolean {
  const expression = node.type === 'ChainExpression' ? node.expression : node;
  return (
    expression.type === 'MemberExpression' &&
    expression.object.type === 'Identifier' &&
    expression.object.name === 'process' &&
    ((!expression.computed &&
      expression.property.type === 'Identifier' &&
      expression.property.name === 'env') ||
      (expression.computed && isEnvStringLiteral(expression.property)))
  );
}

function isProcessEnvMemberExpression(node: Node): boolean {
  const expression = node.type === 'ChainExpression' ? node.expression : node;
  return expression.type === 'MemberExpression' && isProcessEnvExpression(expression.object);
}

function containsProcessEnvMutationTarget(node: Node): boolean {
  if (isProcessEnvExpression(node) || isProcessEnvMemberExpression(node)) {
    return true;
  }

  let found = false;
  forEachChild(node, (child) => {
    found ||= containsProcessEnvMutationTarget(child);
  });
  return found;
}

function isProcessEnvMutationCall(node: CallExpression): boolean {
  if (
    node.callee.type !== 'MemberExpression' ||
    node.callee.computed ||
    node.callee.property.type !== 'Identifier' ||
    node.arguments.length === 0
  ) {
    return false;
  }

  const target = node.arguments[0];
  const receiver = node.callee.object;
  const method = node.callee.property.name;

  return (
    receiver.type === 'Identifier' &&
    isProcessEnvExpression(target) &&
    ((receiver.name === 'Object' &&
      ['assign', 'defineProperties', 'defineProperty'].includes(method)) ||
      (receiver.name === 'Reflect' && ['defineProperty', 'deleteProperty', 'set'].includes(method)))
  );
}

function isDirectProcessEnvMutationNode(node: Node): boolean {
  return (
    (node.type === 'AssignmentExpression' && containsProcessEnvMutationTarget(node.left)) ||
    (node.type === 'UnaryExpression' &&
      node.operator === 'delete' &&
      (isProcessEnvExpression(node.argument) || isProcessEnvMemberExpression(node.argument))) ||
    (node.type === 'UpdateExpression' && isProcessEnvMemberExpression(node.argument)) ||
    (node.type === 'CallExpression' && isProcessEnvMutationCall(node))
  );
}

function isProcessEnvReferenceSnapshotNode(node: Node): boolean {
  function isSnapshotIdentifier(identifier: Node): boolean {
    return (
      identifier.type === 'Identifier' && processEnvSnapshotIdentifierPattern.test(identifier.name)
    );
  }
  return (
    (node.type === 'VariableDeclarator' &&
      isSnapshotIdentifier(node.id) &&
      node.init !== null &&
      isProcessEnvExpression(node.init)) ||
    (node.type === 'AssignmentExpression' &&
      node.operator === '=' &&
      isSnapshotIdentifier(node.left) &&
      isProcessEnvExpression(node.right))
  );
}

// Only files seen in the root scan can keep an allowlist entry active. This
// avoids extra reads and cannot follow an absolute or out-of-root allowlist path.
function findStalePolicyAllowlistFiles(
  allowlist: ReadonlySet<string>,
  diagnostics: readonly HygieneDiagnostic[],
): string[] {
  const activeFiles = new Set(diagnostics.map((diagnostic) => diagnostic.file));
  return [...allowlist].filter((file) => !activeFiles.has(file)).sort();
}

function findBiomeDirectProcessEnvMutationPluginIncludes(): string[] {
  const source = readFileSync(biomeConfigPath, 'utf8');
  const pluginIndex = source.indexOf(`"${directProcessEnvMutationPluginPath}"`);

  if (pluginIndex === -1) {
    throw new Error('Biome process.env mutation plugin is not configured');
  }

  const includesKeyStart = source.slice(0, pluginIndex).lastIndexOf('"includes": [');
  const includesStart = source.indexOf('[', includesKeyStart);
  const includesEnd = source.indexOf(']', includesStart);

  if (
    includesKeyStart === -1 ||
    includesStart === -1 ||
    includesEnd === -1 ||
    includesEnd > pluginIndex
  ) {
    throw new Error('Biome process.env mutation plugin includes are missing or out of order');
  }

  return Array.from(
    source.slice(includesStart, includesEnd).matchAll(/"([^"]+)"/g),
    ([, glob]) => glob,
  );
}

function isTestControlKind(name: string): name is TestControlKind {
  return name === 'only' || name === 'skip' || name === 'skipIf';
}

function hasTestApiBase(expression: Expression, names = testApiNames): boolean {
  let current: Node = expression;

  while (true) {
    if (current.type === 'Identifier') {
      return names.has(current.name);
    }

    if (current.type === 'MemberExpression') {
      current = current.object;
      continue;
    }

    if (current.type === 'CallExpression') {
      current = current.callee;
      continue;
    }

    if (current.type === 'ParenthesizedExpression' || current.type === 'ChainExpression') {
      current = current.expression;
      continue;
    }

    return false;
  }
}

function findTestControlUsage(
  file: HygieneFile,
  node: Node,
  sourceLines: string[],
): TestControlUsage | undefined {
  if (
    node.type !== 'MemberExpression' ||
    node.computed ||
    node.property.type !== 'Identifier' ||
    !isTestControlKind(node.property.name) ||
    !hasTestApiBase(node.object)
  ) {
    return undefined;
  }

  const expression = file.source.slice(node.start, node.end).replace(/\s+/g, ' ');
  const diagnostic = createDiagnostic(file, {
    ruleId: 'test-control',
    start: node.start,
    message: `${node.property.name} is not allowed`,
    snippet: expression,
  });
  const fullLineText = sourceLines[diagnostic.line - 1] ?? '';
  const trimmedLineText = fullLineText.trim();
  return {
    ...diagnostic,
    expression,
    kind: node.property.name,
    fullLineText,
    trimmedLineText,
  };
}

function isAllowedSkip(usage: TestControlUsage) {
  return allowedSkippedTests.some(
    (allowed) =>
      allowed.file === usage.file &&
      allowed.kind === usage.kind &&
      allowed.linePattern.test(usage.trimmedLineText),
  );
}

type SyntaxPolicyResults = {
  directProcessEnvMutation?: Node;
  collectionMockSetter?: Node;
  hoistedMockSetter?: Node;
  processEnvReferenceSnapshot?: Node;
  sleepPromise?: Node;
  testControlUsages: TestControlUsage[];
};

function scanSyntaxPolicies(file: HygieneFile): SyntaxPolicyResults {
  const results: SyntaxPolicyResults = { testControlUsages: [] };
  const sourceLines = file.source.split(/\r?\n/);
  const factories = findModuleMockFactories(file.sourceFile.body);

  function visit(node: Node, executesAtCollection: boolean) {
    if (executesAtCollection && !results.collectionMockSetter && isPersistentMockSetter(node)) {
      results.collectionMockSetter = node;
    }
    const testControlUsage = findTestControlUsage(file, node, sourceLines);
    if (testControlUsage) {
      results.testControlUsages.push(testControlUsage);
    }
    if (!results.directProcessEnvMutation && isDirectProcessEnvMutationNode(node)) {
      results.directProcessEnvMutation = node;
    }
    if (!results.processEnvReferenceSnapshot && isProcessEnvReferenceSnapshotNode(node)) {
      results.processEnvReferenceSnapshot = node;
    }
    if (!results.sleepPromise && isSleepNewExpression(node)) {
      results.sleepPromise = node;
    }

    let collectionCallback: Node | undefined;
    if (executesAtCollection && node.type === 'CallExpression') {
      collectionCallback = findCollectionCallback(node, factories);
      if (collectionCallback && isViCall(node, 'hoisted')) {
        results.hoistedMockSetter ??= findPersistentMockSetter([collectionCallback], {
          enterRootFunction: true,
        });
      }
    }
    forEachChild(node, (child) =>
      visit(
        child,
        executesAtCollection && (!isFunctionLikeNode(child) || child === collectionCallback),
      ),
    );
  }

  visit(file.sourceFile, true);
  return results;
}

type FilePolicyResults = {
  directProcessEnvMutation: HygieneDiagnostic[];
  hoistedPersistentMock: HygieneDiagnostic[];
  moduleScopePersistentMock: HygieneDiagnostic[];
  processEnvReferenceSnapshot: HygieneDiagnostic[];
  sleepPromise: HygieneDiagnostic[];
  testControlUsages: TestControlUsage[];
};

type RootPolicyResults = FilePolicyResults & {
  scanSummary: HygieneScanSummary;
};

function createEmptyPolicyResults(): FilePolicyResults {
  return {
    directProcessEnvMutation: [],
    hoistedPersistentMock: [],
    moduleScopePersistentMock: [],
    processEnvReferenceSnapshot: [],
    sleepPromise: [],
    testControlUsages: [],
  };
}

function addPolicyDiagnostic(
  diagnostics: HygieneDiagnostic[],
  file: HygieneFile,
  finding: Node | undefined,
  ruleId: string,
  message: string,
) {
  if (!finding) {
    return;
  }

  diagnostics.push(
    createDiagnostic(file, {
      ruleId,
      start: finding.start,
      message,
      snippet: file.source.slice(finding.start, finding.end),
    }),
  );
}

function scanFilePolicies(file: HygieneFile): FilePolicyResults {
  const results = createEmptyPolicyResults();
  const syntaxResults = scanSyntaxPolicies(file);
  results.testControlUsages.push(...syntaxResults.testControlUsages);
  // Preserve the existing file-level reset rule, including defaults installed
  // by describe callbacks. Use the AST only to anchor its diagnostic.
  if (hoistedMockPattern.test(file.source) && !mockImplementationResetPattern.test(file.source)) {
    const match = persistentMockImplementationPattern.exec(file.source);
    if (match) {
      const setter = syntaxResults.hoistedMockSetter ?? syntaxResults.collectionMockSetter;
      results.hoistedPersistentMock.push(
        createDiagnostic(file, {
          ruleId: 'hoisted-persistent-mock-reset',
          start: setter?.start ?? match.index,
          message:
            'hoisted mocks with persistent implementations must reset implementations with mockReset() or vi.resetAllMocks()',
          ...(setter ? { snippet: file.source.slice(setter.start, setter.end) } : {}),
        }),
      );
    }
  }
  addPolicyDiagnostic(
    results.directProcessEnvMutation,
    file,
    syntaxResults.directProcessEnvMutation,
    'direct-process-env-mutation',
    'use mockProcessEnv() or vi.stubEnv() instead of direct process.env mutation',
  );
  addPolicyDiagnostic(
    results.processEnvReferenceSnapshot,
    file,
    syntaxResults.processEnvReferenceSnapshot,
    'process-env-reference-snapshot',
    'snapshot process.env with { ...process.env } instead of by reference',
  );
  addPolicyDiagnostic(
    results.sleepPromise,
    file,
    syntaxResults.sleepPromise,
    'set-timeout-sleep-wait',
    "replace 'await new Promise(r => setTimeout(r, ms))' with vi.useFakeTimers() + vi.runAllTimersAsync(), or testing-library waitFor()",
  );
  addPolicyDiagnostic(
    results.moduleScopePersistentMock,
    file,
    findModuleScopePersistentMockWithoutReset(file),
    'module-scope-persistent-mock-reset',
    'module-scope persistent mock setters (mockReturnValue/mockResolvedValue/etc) require vi.resetAllMocks() in a beforeEach that covers every test scope',
  );
  return results;
}

function appendPolicyResults(target: FilePolicyResults, source: FilePolicyResults) {
  target.directProcessEnvMutation.push(...source.directProcessEnvMutation);
  target.hoistedPersistentMock.push(...source.hoistedPersistentMock);
  target.moduleScopePersistentMock.push(...source.moduleScopePersistentMock);
  target.processEnvReferenceSnapshot.push(...source.processEnvReferenceSnapshot);
  target.sleepPromise.push(...source.sleepPromise);
  target.testControlUsages.push(...source.testControlUsages);
}

function sortPolicyResults(results: FilePolicyResults): FilePolicyResults {
  return {
    directProcessEnvMutation: sortDiagnostics(results.directProcessEnvMutation),
    hoistedPersistentMock: sortDiagnostics(results.hoistedPersistentMock),
    moduleScopePersistentMock: sortDiagnostics(results.moduleScopePersistentMock),
    processEnvReferenceSnapshot: sortDiagnostics(results.processEnvReferenceSnapshot),
    sleepPromise: sortDiagnostics(results.sleepPromise),
    testControlUsages: [...results.testControlUsages].sort(compareDiagnostics),
  };
}

function scanRootTestPolicies(rootDir = testDir): RootPolicyResults {
  const results = createEmptyPolicyResults();
  const scanSummary = scanHygieneFiles({
    rootDir,
    excludeFiles: [thisFile],
    scanFile(file) {
      appendPolicyResults(results, scanFilePolicies(file));
    },
  });

  return {
    ...sortPolicyResults(results),
    scanSummary,
  };
}

function scanFixturePolicies(source: string, file = 'fixture.test.ts'): FilePolicyResults {
  return scanFilePolicies(createHygieneFile({ file, source }));
}

const rootPolicyResults = scanRootTestPolicies();

describe('root test hygiene', () => {
  const rootUsages = rootPolicyResults.testControlUsages;

  it('accounts for every discovered file in the streaming scan', () => {
    expect(rootPolicyResults.scanSummary.excludedFiles).toBe(1);
    expect(
      rootPolicyResults.scanSummary.scannedFiles +
        rootPolicyResults.scanSummary.excludedFiles +
        rootPolicyResults.scanSummary.missingFiles,
    ).toBe(rootPolicyResults.scanSummary.discoveredFiles);
  });

  it('reports the source of every policy violation across the discovered test files', () => {
    const root = createTempDir();
    onTestFinished(() => removeTempDir(root));
    mkdirSync(path.join(root, 'nested'));
    const file = 'nested/fixture.test.ts';
    writeFileSync(path.join(root, 'fixture.test.ts'), 'test.only("first", () => {});');
    const source = [
      '// 😀 café',
      '  it.skip("case", () => {});',
      'const safe = vi.hoisted(() => vi.fn());',
      'const unsafe = vi.hoisted(() =>',
      '  vi.fn().mockResolvedValue({ ok: true }),',
      ');',
      '  process.env.API_KEY = "test";',
      'const originalEnv = process.env;',
      'await new Promise(r => setTimeout(r, 10));',
      'const loaded = vi.fn().mockReturnValue(7);',
    ].join('\r\n');
    writeFileSync(path.join(root, file), source);
    const at = (ruleId: string, line: number, column: number, snippet: string) => ({
      file,
      ruleId,
      line,
      column,
      snippet,
    });
    expect(scanRootTestPolicies(root)).toMatchObject({
      testControlUsages: [
        { file: 'fixture.test.ts', kind: 'only', expression: 'test.only' },
        { ...at('test-control', 2, 3, 'it.skip'), fullLineText: '  it.skip("case", () => {});' },
      ],
      hoistedPersistentMock: [
        {
          ...at('hoisted-persistent-mock-reset', 5, 3, 'vi.fn().mockResolvedValue({ ok: true })'),
          message: expect.stringContaining('mockReset() or vi.resetAllMocks()'),
        },
      ],
      directProcessEnvMutation: [
        at('direct-process-env-mutation', 7, 3, 'process.env.API_KEY = "test"'),
      ],
      processEnvReferenceSnapshot: [
        at('process-env-reference-snapshot', 8, 7, 'originalEnv = process.env'),
      ],
      sleepPromise: [at('set-timeout-sleep-wait', 9, 7, 'new Promise(r => setTimeout(r, 10))')],
      moduleScopePersistentMock: [
        at('module-scope-persistent-mock-reset', 10, 16, 'vi.fn().mockReturnValue(7)'),
      ],
    });
  });

  it('finds nested and conditional test controls amid quoted fixtures and comments', () => {
    const source = [
      '// describe.only("not executable", () => {})',
      'const patch = `test.skip("auth validation", () => {})`;',
      'fs.writeFileSync(path, "it.skip(\\"case\\", () => {})");',
      'describe.only("suite", () => {});',
      'test.concurrent.only("case", () => {});',
      'test.each([1]).only("case", () => {});',
      'const maybeIt = condition ? it : it.skip;',
      'it.skipIf(process.platform === "win32")("case", () => {});',
    ].join('\n');
    expect(scanFixturePolicies(source).testControlUsages).toMatchObject([
      { kind: 'only', expression: 'describe.only' },
      { kind: 'only', expression: 'test.concurrent.only' },
      { kind: 'only', expression: 'test.each([1]).only' },
      { kind: 'skip', expression: 'it.skip', line: 7 },
      { kind: 'skipIf', expression: 'it.skipIf' },
    ]);
  });

  it('does not commit focused root tests', () => {
    const focusedUsages = rootUsages.filter((usage) => usage.kind === 'only').map(formatDiagnostic);

    expect(focusedUsages).toEqual([]);
  });

  it('keeps root skipped tests explicit and allowlisted', () => {
    const unapprovedSkips = rootUsages
      .filter((usage) => usage.kind !== 'only')
      .filter((usage) => !isAllowedSkip(usage))
      .map(formatDiagnostic);

    expect(unapprovedSkips).toEqual([]);
  });

  it('keeps the root skip allowlist scoped to active skips', () => {
    const skippedUsages = rootUsages.filter((usage) => usage.kind !== 'only');
    const staleAllowlistEntries = allowedSkippedTests
      .filter(
        (allowed) =>
          !skippedUsages.some(
            (usage) =>
              usage.file === allowed.file &&
              usage.kind === allowed.kind &&
              allowed.linePattern.test(usage.trimmedLineText),
          ),
      )
      .map((allowed) => `${allowed.file}: ${allowed.kind} allowlist is stale: ${allowed.reason}`);

    expect(staleAllowlistEntries).toEqual([]);
  });

  it.each(['mock.mockReset()', 'vi.resetAllMocks()'])(
    'allows a hoisted default with %s',
    (reset) => {
      const source =
        'const mock = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));\n' +
        'beforeEach(() => ' +
        reset +
        ');';
      expect(scanFixturePolicies(source).hoistedPersistentMock).toEqual([]);
    },
  );

  it.each([
    [
      'an object method',
      'const mock = vi.hoisted(() => ({ connect: vi.fn().mockImplementation(() => undefined) }));',
      3,
      43,
      'vi.fn().mockImplementation(() => undefined)',
    ],
    [
      'a suite callback',
      'const mock = vi.hoisted(() => vi.fn());\ndescribe("suite", () => {\n  mock.mockReturnValue("default");\n});',
      5,
      3,
      'mock.mockReturnValue("default")',
    ],
    [
      'a parameterized suite',
      'const mock = vi.hoisted(() => vi.fn());\ndescribe.each([1])("suite", () => {\n  mock.mockReturnValue("unsafe");\n});',
      5,
      3,
      'mock.mockReturnValue("unsafe")',
    ],
    [
      'a named factory',
      'const factory = () => vi.fn().mockReturnValue("unsafe");\nconst mock = vi.hoisted(factory);',
      3,
      23,
      'vi.fn().mockReturnValue("unsafe")',
    ],
  ] as const)(
    'locates the persistent hoisted setter at collection in %s',
    (_case, source, line, column, snippet) => {
      const decoys =
        'it("safe", () => vi.fn().mockReturnValue("safe"));\nbeforeEach(() => vi.clearAllMocks());\n';
      expect(scanFixturePolicies(decoys + source).hoistedPersistentMock).toMatchObject([
        { line, column, snippet },
      ]);
    },
  );

  it.each([
    'process.env.OPENAI_API_KEY = "test-key";',
    'process.env.OPENAI_API_KEY += "-suffix";',
    'process.env.OPENAI_API_KEY ||= "test-key";',
    'process.env["OPENAI_API_KEY"] = "test-key";',
    'process.env["OPENAI_API_KEY"] ??= "test-key";',
    'process.env[key] &&= "test-key";',
    'process["env"].OPENAI_API_KEY = "test-key";',
    'process["env"]["OPENAI_API_KEY"] = "test-key";',
    'process.env.OPENAI_API_KEY++;',
    '++process.env["OPENAI_API_KEY"];',
    'delete process.env.OPENAI_API_KEY;',
    'delete process.env["OPENAI_API_KEY"];',
    'delete process.env?.OPENAI_API_KEY;',
    'delete process?.env?.OPENAI_API_KEY;',
    'delete process["env"].OPENAI_API_KEY;',
    'delete process.env;',
    'process.env = { ...process.env, OPENAI_API_KEY: "test-key" };',
    'Object.assign(process.env, { OPENAI_API_KEY: "test-key" });',
    'Object.assign(process?.env, { OPENAI_API_KEY: "test-key" });',
    'Object.assign(process["env"], { OPENAI_API_KEY: "test-key" });',
    'Object.defineProperty(process.env, "OPENAI_API_KEY", { value: "test-key" });',
    'Object.defineProperties(process.env, { OPENAI_API_KEY: { value: "test-key" } });',
    'Reflect.defineProperty(process.env, "OPENAI_API_KEY", { value: "test-key" });',
    'Reflect.deleteProperty(process.env, "OPENAI_API_KEY");',
    'Reflect.set(process.env, "OPENAI_API_KEY", "test-key");',
    'pr\\u006fcess.env.OPENAI_API_KEY = "test-key";',
    'process.\\u0065nv.OPENAI_API_KEY = "test-key";',
    'process["\\x65nv"].OPENAI_API_KEY = "test-key";',
  ])('detects direct process.env mutation in %s', (source) => {
    expect(scanFixturePolicies(source).directProcessEnvMutation).toHaveLength(1);
  });

  it('allows scoped environment changes, copies and read-only references', () => {
    const result = scanFixturePolicies(
      [
        'const restoreEnv = mockProcessEnv({ OPENAI_API_KEY: "test-key" });',
        'vi.stubEnv("OPENAI_API_KEY", "test-key");',
        'const env = { ...process.env, NO_COLOR: "1" };',
        'const current = process.env[key] ?? process["env"][key];',
        'if (process.env.OPENAI_API_KEY === "test-key") {}',
        'Object.assign(env, { OPENAI_API_KEY: "test-key" });',
        'Reflect.set(env, "OPENAI_API_KEY", "test-key");',
        '// process.env.OPENAI_API_KEY = "test-key";',
        'const originalEnv = { ...process.env };',
        'const originalApiKey = process.env.OPENAI_API_KEY;',
        'const envReference = process.env;',
        '// const originalEnv = process.env;',
      ].join('\n'),
    );
    expect(result.directProcessEnvMutation).toEqual([]);
    expect(result.processEnvReferenceSnapshot).toEqual([]);
  });

  it.each([
    'const originalEnv = process.env;',
    'const originalEnv = process?.env;',
    'const originalEnv = process?.["env"];',
    'const originalEnv = process["env"];',
    'originalEnv = process.env;',
    'const ORIGINAL_ENV = process.env;',
    'const originalEnv = pr\\u006fcess.env;',
    'const originalEnv = process["\\x65nv"];',
  ])('detects process.env reference snapshots in %s', (source) => {
    expect(scanFixturePolicies(source).processEnvReferenceSnapshot).toHaveLength(1);
  });

  describe.each([
    ['hoistedPersistentMock', legacyHoistedPersistentMockFiles],
    ['moduleScopePersistentMock', legacyModuleScopePersistentMockFiles],
    ['directProcessEnvMutation', legacyDirectProcessEnvMutationFiles],
    ['sleepPromise', legacySleepPromiseFiles],
  ] as const)('%s allowlist', (policy, allowedFiles) => {
    const diagnostics = rootPolicyResults[policy];

    it('reports violations outside the allowlist', () => {
      const unexpected = diagnostics.filter(({ file }) => !allowedFiles.has(file));
      expect(unexpected.map(formatDiagnostic)).toEqual([]);
    });

    it('keeps only files with an active violation', () => {
      expect(findStalePolicyAllowlistFiles(allowedFiles, diagnostics)).toEqual([]);
    });
  });

  it('keeps only scanned violations active in policy allowlists', () => {
    const diagnostics = scanFixturePolicies(
      'process.env.API_KEY = "test";',
      'database.test.ts',
    ).directProcessEnvMutation;
    expect(
      findStalePolicyAllowlistFiles(
        new Set(['database.test.ts', 'missing-policy-allowlist.test.ts']),
        diagnostics,
      ),
    ).toEqual(['missing-policy-allowlist.test.ts']);
    expect(findStalePolicyAllowlistFiles(new Set(['database.test.ts']), [])).toEqual([
      'database.test.ts',
    ]);
  });

  it('rejects out-of-root and noncanonical allowlist paths without reading them', () => {
    const invalidFiles = [
      '../src/app/src/stores/redteamJobStore.test.ts',
      path.join(repoRoot, 'src/app/src/stores/redteamJobStore.test.ts'),
      './database.test.ts',
      'nested/../database.test.ts',
      'test-hygiene.test.ts',
    ];
    const diagnostics = scanFixturePolicies(
      'process.env.API_KEY = "test";',
      'database.test.ts',
    ).directProcessEnvMutation;

    expect(findStalePolicyAllowlistFiles(new Set(invalidFiles), diagnostics)).toEqual(
      [...invalidFiles].sort(),
    );
  });

  it('keeps new root tests from snapshotting process.env by reference', () => {
    const unapprovedFiles = rootPolicyResults.processEnvReferenceSnapshot.map(formatDiagnostic);

    expect(unapprovedFiles).toEqual([]);
  });

  it('applies the Biome process.env mutation rule to repo TypeScript and JavaScript files', () => {
    expect(findBiomeDirectProcessEnvMutationPluginIncludes()).toEqual(
      directProcessEnvMutationPluginIncludes,
    );
  });

  it.each([
    'await new Promise((resolve) => setTimeout(resolve, 100));',
    'const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
    'await new Promise(function (resolve) { setTimeout(resolve, 1000); });',
    'await new Promise((resolve) => { setTimeout(resolve, 50); });',
    'await new Promise((resolve = fallback) => setTimeout(resolve, 100));',
    'await new Pro\\u006dise((resolve) => setTi\\u006deout(resolve, 100));',
  ])('detects setTimeout-based sleep waits in %s', (source) => {
    expect(scanFixturePolicies(source).sleepPromise).toHaveLength(1);
  });

  it('allows fake timers, polling, callbacks and event-based promise resolution', () => {
    const source = [
      'await vi.runAllTimersAsync();',
      'vi.advanceTimersByTime(1000);',
      'await waitFor(() => expect(mock).toHaveBeenCalled());',
      'setTimeout(() => callback(), 100);',
      'await new Promise((resolve) => fetcher.on("done", resolve));',
    ].join('\n');
    expect(scanFixturePolicies(source).sleepPromise).toEqual([]);
  });

  it.each([
    "vi.mock('proxy-agent', () => ({ ProxyAgent: vi.fn().mockImplementation(function () {}) }));",
    "vi.mock('node-fetch', () => ({ default: vi.fn().mockResolvedValue({ json: () => ({ ok: true }) }) }));",
    'export const baseClient = vi.fn().mockReturnValue({ id: "default" });',
    'vi.mocked(client).mockResolvedValue({ ok: true });',
    "vi?.mock('foo', () => ({ fn: vi.fn().mockReturnValue('default') }));",
    "vi.mock?.('foo', () => ({ fn: vi.fn().mockReturnValue('default') }));",
    'class Helper { static { Helper.fn = vi.fn().mockReturnValue("x"); } }',
    "const factory = () => ({ fn: vi.fn().mockReturnValue('default') }); vi.mock('foo', factory);",
    "export const factory = () => ({ fn: vi.fn().mockReturnValue('default') }); vi.mock('foo', factory);",
    "function factory() { return { fn: vi.fn().mockReturnValue('default') }; } vi.mock('foo', factory);",
    "export function factory() { return { fn: vi.fn().mockReturnValue('default') }; } vi.mock('foo', factory);",
    'const helper = { [vi.fn().mockReturnValue("key")]() {} };',
    'const helper = { get [vi.fn().mockReturnValue("key")]() { return 1; } };',
    'const helper = { set [vi.fn().mockReturnValue("key")](value) {} };',
    'vi.mock("fixture", () => ({ [vi.fn().mockReturnValue("key")]() {} }));',
  ])('detects a persistent setter executed at module load in %s', (source) => {
    expect(scanFixturePolicies(source).moduleScopePersistentMock).toHaveLength(1);
  });

  it('allows setters deferred to tests, helpers and constructors', () => {
    const source = [
      "vi.mock('proxy-agent', () => ({ ProxyAgent: vi.fn() }));",
      'it("uses proxy", () => vi.mocked(ProxyAgent).mockReturnValue({}));',
      'const buildMock = () => vi.fn().mockReturnValue("default");',
      'beforeEach(() => { buildMock(); vi.fn().mockReturnValue("ok"); });',
      'function setupMock() { return vi.fn().mockResolvedValue({ ok: true }); }',
      'class Helper { constructor() { this.fn = vi.fn().mockReturnValue("x"); } }',
    ].join('\n');
    expect(scanFixturePolicies(source).moduleScopePersistentMock).toEqual([]);
  });

  it.each([
    'setup() { return vi.fn().mockReturnValue("default"); }',
    'async setup() { return vi.fn().mockResolvedValue("default"); }',
    '*setup() { yield vi.fn().mockReturnValue("default"); }',
    'get mock() { return vi.fn().mockReturnValue("default"); }',
    'set mock(value) { vi.fn().mockReturnValue(value); }',
    'setup(mock = vi.fn().mockReturnValue("default")) {}',
    'setup() { return { [vi.fn().mockReturnValue("key")]() {} }; }',
  ])('allows deferred object method setters in %s', (method) => {
    expect(scanFixturePolicies(`const helper = { ${method} };`).moduleScopePersistentMock).toEqual(
      [],
    );
    const hoisted = scanSyntaxPolicies(
      createHygieneFile({
        file: 'fixture.test.ts',
        source: `const helper = vi.hoisted(() => ({ ${method} }));`,
      }),
    );
    expect(hoisted.hoistedMockSetter).toBeUndefined();
    expect(hoisted.collectionMockSetter).toBeUndefined();
    expect(
      scanFixturePolicies(`vi.mock("fixture", () => ({ ${method} }));`).moduleScopePersistentMock,
    ).toEqual([]);
  });

  it('locates eager computed object method keys in hoisted factories', () => {
    const source = 'const helper = vi.hoisted(() => ({ [vi.fn().mockReturnValue("key")]() {} }));';
    expect(scanFixturePolicies(source).hoistedPersistentMock).toMatchObject([
      {
        line: 1,
        column: source.indexOf('vi.fn()') + 1,
        snippet: 'vi.fn().mockReturnValue("key")',
      },
    ]);
  });

  it.each([
    '// vi.resetAllMocks();',
    'const example = "vi.resetAllMocks()";',
    'vi.resetAllMocks();',
    'it("case", () => vi.resetAllMocks());',
    'afterEach(() => vi.resetAllMocks());',
    'beforeAll(() => vi.resetAllMocks());',
    'beforeEach(() => { const deferred = () => vi.resetAllMocks(); });',
    'beforeEach(function* () { vi.resetAllMocks(); });',
    'beforeEach(() => { if (enabled) { vi.resetAllMocks(); } });',
    'beforeEach(() => enabled && vi.resetAllMocks());',
    'beforeEach(() => { return; vi.resetAllMocks(); });',
    'beforeEach(() => { return configure(); vi.resetAllMocks(); });',
    'beforeEach(() => { return enabled && vi.resetAllMocks(); });',
    'it("case", () => { beforeEach(() => vi.resetAllMocks()); });',
    'if (enabled) { beforeEach(() => vi.resetAllMocks()); }',
    'enabled && beforeEach(() => vi.resetAllMocks());',
    'describe("suite", () => { it("case", () => {}); return; beforeEach(() => vi.resetAllMocks()); });',
    'describe("suite", () => { it("case", () => {}); switch (value) { default: return; } beforeEach(() => vi.resetAllMocks()); });',
  ])('requires an unconditional beforeEach reset instead of %s', (reset) => {
    const source = `const mock = vi.fn().mockReturnValue("default");\n${reset}`;

    expect(scanFixturePolicies(source).moduleScopePersistentMock).toHaveLength(1);
  });

  it.each([
    'beforeEach(() => vi.resetAllMocks());',
    'beforeEach(async () => { await vi.resetAllMocks(); });',
    'beforeEach(() => { return vi.resetAllMocks(); });',
    'beforeEach(async () => { return await vi.resetAllMocks(); });',
    'beforeEach(function () { vi.resetAllMocks(); });',
    'beforeEach(() => { const helper = { setup() { return; } }; vi.resetAllMocks(); });',
    'if (enabled) { configure(); } beforeEach(() => vi.resetAllMocks());',
    'beforeEach(() => { if (enabled) { configure(); } vi.resetAllMocks(); });',
    'describe("suite", () => { beforeEach(() => vi.resetAllMocks()); it("case", () => {}); });',
    'beforeEach(() => vi.resetAllMocks()); describe("suite", () => { it("case", () => {}); });',
    'describe.each`value\n${1}`("suite", () => { beforeEach(() => vi.resetAllMocks()); it("case", () => {}); });',
  ])('recognizes beforeEach resets for the collected tests in %s', (reset) => {
    const source = `const mock = vi.fn().mockReturnValue("default");\n${reset}`;

    expect(scanFixturePolicies(source).moduleScopePersistentMock).toEqual([]);
  });

  it('does not let a sibling suite reset suppress an uncovered test', () => {
    const source = [
      'const mock = vi.fn().mockReturnValue("default");',
      'describe("covered", () => {',
      '  beforeEach(() => vi.resetAllMocks());',
      '  it("case", () => {});',
      '});',
      'describe("uncovered", () => { it("case", () => {}); });',
    ].join('\n');

    expect(scanFixturePolicies(source).moduleScopePersistentMock).toHaveLength(1);
  });

  it('does not assume named suite callbacks have reset coverage', () => {
    const source = [
      'const mock = vi.fn().mockReturnValue("default");',
      'function uncovered() { it("case", () => {}); }',
      'describe("covered", () => { beforeEach(() => vi.resetAllMocks()); it("case", () => {}); });',
      'describe("uncovered", uncovered);',
    ].join('\n');

    expect(scanFixturePolicies(source).moduleScopePersistentMock).toHaveLength(1);
  });

  it.each([
    ['vi.restoreAllMocks()', 1],
    ['vi.mocked(bar).mockReset()', 1],
    ['vi.resetAllMocks()', 0],
  ] as const)('checks whether %s clears both module defaults', (reset, count) => {
    const source = [
      "vi.mock('foo', () => ({",
      "  bar: vi.fn().mockReturnValue('bar-default'),",
      "  baz: vi.fn().mockReturnValue('baz-default'),",
      '}));',
      'beforeEach(() => ' + reset + ');',
    ].join('\n');
    expect(scanFixturePolicies(source).moduleScopePersistentMock).toHaveLength(count);
  });
});
