import nunjucks from 'nunjucks';
import { getEnvBool, getEnvOverrides, isTemplateProcessEnvDisabled } from '../envars';
import logger from '../logger';

import type { NunjucksFilterMap } from '../types/index';

type NunjucksAstNode = {
  fields?: readonly string[];
  typename?: string;
  value?: unknown;
  [field: string]: unknown;
};

type NunjucksParser = {
  parse: (template: string) => NunjucksAstNode;
};

type NunjucksWithParser = typeof nunjucks & {
  parser?: NunjucksParser;
};

type NunjucksParentContext = {
  field: string;
  node: NunjucksAstNode;
};

type ParseResult = { ok: true; ast: NunjucksAstNode } | { ok: false };

type AstTraversalTask = {
  node: NunjucksAstNode;
  parent?: NunjucksParentContext;
};

function isNunjucksAstNode(value: unknown): value is NunjucksAstNode {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as { typename?: unknown }).typename === 'string',
  );
}

function getNunjucksParser(): NunjucksParser | undefined {
  return (nunjucks as unknown as NunjucksWithParser).parser;
}

function parseNunjucksTemplate(template: string): ParseResult {
  const parser = getNunjucksParser();
  if (!parser || typeof parser.parse !== 'function') {
    // Nunjucks private parser export is missing — likely a version drift.
    // Surface it once at debug level and signal parse failure so callers
    // can fall back conservatively.
    logger.debug(
      '[templates] nunjucks.parser.parse is not available; falling back to conservative detection',
    );
    return { ok: false };
  }
  try {
    return { ok: true, ast: parser.parse(template) };
  } catch (err) {
    logger.debug('[templates] nunjucks parse failed; falling back to conservative detection', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false };
  }
}

function isNonReferenceSymbol(parent?: NunjucksParentContext): boolean {
  if (!parent) {
    return false;
  }

  return (
    (parent.node.typename === 'Pair' && parent.field === 'key') ||
    (parent.node.typename === 'Filter' && parent.field === 'name') ||
    (parent.node.typename === 'Is' && parent.field === 'right') ||
    (parent.node.typename === 'Set' && parent.field === 'targets') ||
    (isForLikeNode(parent.node) && parent.field === 'name') ||
    (parent.node.typename === 'Macro' && parent.field === 'name') ||
    (parent.node.typename === 'Import' && parent.field === 'target') ||
    (parent.node.typename === 'FromImport' && parent.field === 'names')
  );
}

function getSymbolName(node: unknown): string | undefined {
  return isNunjucksAstNode(node) && node.typename === 'Symbol' && typeof node.value === 'string'
    ? node.value
    : undefined;
}

function collectBindingNames(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item) => collectBindingNames(item));
  }

  const symbolName = getSymbolName(node);
  if (symbolName) {
    return [symbolName];
  }

  if (!isNunjucksAstNode(node) || !Array.isArray(node.children)) {
    return [];
  }

  return node.children.flatMap((child) => collectBindingNames(child));
}

function addBindingNames(scope: ReadonlySet<string>, node: unknown): Set<string> {
  const nextScope = new Set(scope);
  for (const name of collectBindingNames(node)) {
    nextScope.add(name);
  }
  return nextScope;
}

function addNamesToScope(scope: ReadonlySet<string>, names: readonly string[]): Set<string> {
  const nextScope = new Set(scope);
  for (const name of names) {
    nextScope.add(name);
  }
  return nextScope;
}

function addLoopBindingNames(scope: ReadonlySet<string>, node: unknown): Set<string> {
  return addNamesToScope(addBindingNames(scope, node), ['loop']);
}

function addBindingNamesInPlace(scope: Set<string>, node: unknown): void {
  for (const name of collectBindingNames(node)) {
    scope.add(name);
  }
}

function addNamesInPlace(scope: Set<string>, names: readonly string[]): void {
  for (const name of names) {
    scope.add(name);
  }
}

function pushAstFieldTasks(stack: AstTraversalTask[], node: NunjucksAstNode): void {
  const fields = node.fields ?? [];
  for (let fieldIndex = fields.length - 1; fieldIndex >= 0; fieldIndex--) {
    const field = fields[fieldIndex];
    const parent = { field, node };
    const value = node[field];
    if (Array.isArray(value)) {
      for (let childIndex = value.length - 1; childIndex >= 0; childIndex--) {
        const child = value[childIndex];
        if (isNunjucksAstNode(child)) {
          stack.push({ node: child, parent });
        }
      }
    } else if (isNunjucksAstNode(value)) {
      stack.push({ node: value, parent });
    }
  }
}

function collectFromImportBindingNames(namesNode: unknown): string[] {
  if (!isNunjucksAstNode(namesNode) || !Array.isArray(namesNode.children)) {
    return [];
  }

  const names: string[] = [];
  for (const child of namesNode.children) {
    const plainImportName = getSymbolName(child);
    if (plainImportName) {
      names.push(plainImportName);
      continue;
    }

    if (isNunjucksAstNode(child) && child.typename === 'Pair') {
      const aliasName = getSymbolName(child.value);
      if (aliasName) {
        names.push(aliasName);
      }
    }
  }
  return names;
}

function astNodeListReferencesVariable(
  nodes: readonly unknown[],
  variableName: string,
  parent: NunjucksParentContext,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const scope = new Set(boundSymbols);
  for (const item of nodes) {
    if (!isNunjucksAstNode(item)) {
      continue;
    }
    if (astReferencesVariable(item, variableName, parent, scope)) {
      return true;
    }
    if (item.typename === 'Set') {
      addBindingNamesInPlace(scope, item.targets);
    } else if (item.typename === 'Macro') {
      addBindingNamesInPlace(scope, item.name);
    } else if (item.typename === 'Import') {
      addBindingNamesInPlace(scope, item.target);
    } else if (item.typename === 'FromImport') {
      addNamesInPlace(scope, collectFromImportBindingNames(item.names));
    }
  }
  return false;
}

function astChildReferencesVariable(
  node: NunjucksAstNode,
  field: string,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const child = node[field];
  if (Array.isArray(child)) {
    return child.some(
      (item) =>
        isNunjucksAstNode(item) &&
        astReferencesVariable(item, variableName, { field, node }, boundSymbols),
    );
  }
  return (
    isNunjucksAstNode(child) &&
    astReferencesVariable(child, variableName, { field, node }, boundSymbols)
  );
}

function isForLikeNode(node: NunjucksAstNode): boolean {
  return node.typename === 'For' || node.typename === 'AsyncEach' || node.typename === 'AsyncAll';
}

function forLikeNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const loopScope = addLoopBindingNames(boundSymbols, node.name);
  return (
    astChildReferencesVariable(node, 'arr', variableName, boundSymbols) ||
    astChildReferencesVariable(node, 'body', variableName, loopScope) ||
    astChildReferencesVariable(node, 'else_', variableName, boundSymbols)
  );
}

/**
 * Walk a Nunjucks macro/caller signature left-to-right. Positional args and
 * earlier keyword defaults are visible to later defaults, but the current
 * keyword is not bound until its own default value has been evaluated.
 */
function analyzeSignatureArgs(
  argsNode: unknown,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): { paramNames: string[]; referencesVariable: boolean } {
  const paramNames: string[] = [];
  if (!isNunjucksAstNode(argsNode) || !Array.isArray(argsNode.children)) {
    return { paramNames, referencesVariable: false };
  }

  const defaultScope = new Set(boundSymbols);
  for (const child of argsNode.children) {
    if (!isNunjucksAstNode(child)) {
      continue;
    }
    const positionalParamName = getSymbolName(child);
    if (positionalParamName) {
      paramNames.push(positionalParamName);
      defaultScope.add(positionalParamName);
      continue;
    }
    if (child.typename === 'KeywordArgs' && Array.isArray(child.children)) {
      for (const pair of child.children) {
        const keywordParamName =
          isNunjucksAstNode(pair) && pair.typename === 'Pair' ? getSymbolName(pair.key) : undefined;
        if (
          isNunjucksAstNode(pair) &&
          pair.typename === 'Pair' &&
          astChildReferencesVariable(pair, 'value', variableName, defaultScope)
        ) {
          return { paramNames, referencesVariable: true };
        }
        if (keywordParamName) {
          paramNames.push(keywordParamName);
          defaultScope.add(keywordParamName);
        }
      }
      continue;
    }
    if (
      astReferencesVariable(
        child,
        variableName,
        { field: 'children', node: argsNode },
        defaultScope,
      )
    ) {
      return { paramNames, referencesVariable: true };
    }
  }

  return { paramNames, referencesVariable: false };
}

function macroNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const { paramNames, referencesVariable } = analyzeSignatureArgs(
    node.args,
    variableName,
    boundSymbols,
  );
  if (referencesVariable) {
    return true;
  }

  // Walk the body with the full macro scope (outer + param names + macro name).
  const macroScope = addNamesToScope(boundSymbols, paramNames);
  const macroName = getSymbolName(node.name);
  if (macroName) {
    macroScope.add(macroName);
  }
  return astChildReferencesVariable(node, 'body', variableName, macroScope);
}

function isNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  if (astChildReferencesVariable(node, 'left', variableName, boundSymbols)) {
    return true;
  }

  const right = node.right;
  if (!isNunjucksAstNode(right)) {
    return false;
  }

  if (right.typename === 'FunCall') {
    return astChildReferencesVariable(right, 'args', variableName, boundSymbols);
  }

  return (
    right.typename !== 'Symbol' &&
    astReferencesVariable(right, variableName, { field: 'right', node }, boundSymbols)
  );
}

function setNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  return (
    astChildReferencesVariable(node, 'value', variableName, boundSymbols) ||
    astChildReferencesVariable(node, 'body', variableName, boundSymbols)
  );
}

function fromImportNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  // `{% from template import a, b as c %}` — the template expression may
  // reference variables, but the `names` list introduces local bindings
  // (both plain and aliased) and must never be walked as references.
  return astChildReferencesVariable(node, 'template', variableName, boundSymbols);
}

function blockNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  // `{% block name %}...{% endblock %}` — `name` is a template-inheritance
  // label, not a variable reference. Only the body can reference variables.
  return astChildReferencesVariable(node, 'body', variableName, boundSymbols);
}

function callerNodeReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const { paramNames, referencesVariable } = analyzeSignatureArgs(
    node.args,
    variableName,
    boundSymbols,
  );
  if (referencesVariable) {
    return true;
  }

  const callerScope = addNamesToScope(boundSymbols, paramNames);
  return astChildReferencesVariable(node, 'body', variableName, callerScope);
}

function isAstReferenceSpecializedNode(node: NunjucksAstNode): boolean {
  return (
    node.typename === 'Root' ||
    node.typename === 'NodeList' ||
    isForLikeNode(node) ||
    node.typename === 'Macro' ||
    node.typename === 'Is' ||
    node.typename === 'Set' ||
    node.typename === 'FromImport' ||
    node.typename === 'Block' ||
    node.typename === 'Caller' ||
    node.typename === 'Filter'
  );
}

function astFieldsReferenceVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const stack: AstTraversalTask[] = [];
  pushAstFieldTasks(stack, node);
  while (stack.length > 0) {
    const { node: current, parent } = stack.pop()!;
    if (current.typename === 'Literal' || current.typename === 'TemplateData') {
      continue;
    }
    if (current.typename === 'Symbol') {
      if (
        current.value === variableName &&
        !boundSymbols.has(variableName) &&
        !isNonReferenceSymbol(parent)
      ) {
        return true;
      }
      continue;
    }
    if (isAstReferenceSpecializedNode(current)) {
      if (astReferencesVariable(current, variableName, parent, boundSymbols)) {
        return true;
      }
      continue;
    }
    pushAstFieldTasks(stack, current);
  }
  return false;
}

function astFilterReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  let current: unknown = node;
  let parent: NunjucksParentContext | undefined;
  while (isNunjucksAstNode(current) && current.typename === 'Filter') {
    const argsNode = current.args;
    if (
      !isNunjucksAstNode(argsNode) ||
      !Array.isArray(argsNode.children) ||
      argsNode.children.length === 0
    ) {
      return false;
    }
    parent = { field: 'children', node: argsNode };
    for (let index = 1; index < argsNode.children.length; index++) {
      const arg = argsNode.children[index];
      if (
        isNunjucksAstNode(arg) &&
        astReferencesVariable(arg, variableName, parent, boundSymbols)
      ) {
        return true;
      }
    }
    current = argsNode.children[0];
  }
  return (
    parent !== undefined &&
    isNunjucksAstNode(current) &&
    astReferencesVariable(current, variableName, parent, boundSymbols)
  );
}

function astReferencesVariable(
  node: NunjucksAstNode,
  variableName: string,
  parent?: NunjucksParentContext,
  boundSymbols: ReadonlySet<string> = new Set(),
): boolean {
  if (node.typename === 'Symbol' && node.value === variableName) {
    return !boundSymbols.has(variableName) && !isNonReferenceSymbol(parent);
  }

  if ((node.typename === 'Root' || node.typename === 'NodeList') && Array.isArray(node.children)) {
    return astNodeListReferencesVariable(
      node.children,
      variableName,
      { field: 'children', node },
      boundSymbols,
    );
  }

  if (isForLikeNode(node)) {
    return forLikeNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Macro') {
    return macroNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Is') {
    return isNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Set') {
    return setNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'FromImport') {
    return fromImportNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Block') {
    return blockNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Caller') {
    return callerNodeReferencesVariable(node, variableName, boundSymbols);
  }

  if (node.typename === 'Filter') {
    return astFilterReferencesVariable(node, variableName, boundSymbols);
  }

  return astFieldsReferenceVariable(node, variableName, boundSymbols);
}

// Cached engines and imported macros share this view. Resolve keys from the current
// async scope; enumerate process.env only when a template actually iterates it.
const templateEnv: Record<string, string | undefined> = new Proxy(
  {},
  {
    get(_target, key) {
      if (typeof key !== 'string') {
        return undefined;
      }
      const overrides = getEnvOverrides();
      if (overrides?.[key] !== undefined && Object.prototype.hasOwnProperty.call(overrides, key)) {
        return overrides[key];
      }
      return isTemplateProcessEnvDisabled()
        ? undefined
        : (getEnvOverrides('file')?.[key] ?? process.env[key]);
    },
    has(_target, key) {
      const overrides = getEnvOverrides();
      return (
        typeof key === 'string' &&
        ((overrides?.[key] !== undefined && Object.prototype.hasOwnProperty.call(overrides, key)) ||
          (!isTemplateProcessEnvDisabled() &&
            (getEnvOverrides('file')?.[key] !== undefined ||
              Object.prototype.hasOwnProperty.call(process.env, key))))
      );
    },
    ownKeys() {
      return [
        ...new Set([
          ...(isTemplateProcessEnvDisabled()
            ? []
            : [...Object.keys(process.env), ...Object.keys(getEnvOverrides('file') ?? {})]),
          ...Object.keys(getEnvOverrides() ?? {}),
        ]),
      ];
    },
    getOwnPropertyDescriptor(_target, key) {
      return typeof key === 'string' && key in templateEnv
        ? { value: templateEnv[key], enumerable: true, configurable: true }
        : undefined;
    },
  },
);

/**
 * Get a Nunjucks engine instance with optional filters and configuration.
 * @param filters - Optional map of custom Nunjucks filters.
 * @param throwOnUndefined - Whether to throw an error on undefined variables.
 * @param isGrader - Whether this engine is being used in a grader context.
 * Nunjucks is always enabled in grader mode.
 * @returns A configured Nunjucks environment.
 */
export function getNunjucksEngine(
  filters?: NunjucksFilterMap,
  throwOnUndefined: boolean = false,
  isGrader: boolean = false,
): nunjucks.Environment {
  const env = nunjucks.configure({
    autoescape: false,
    throwOnUndefined,
  });

  env.addGlobal('env', templateEnv);
  const renderString = env.renderString.bind(env);
  env.renderString = ((
    template: string,
    context?: Record<string, unknown> | nunjucks.TemplateCallback<string>,
    callback?: nunjucks.TemplateCallback<string>,
  ) => {
    if (typeof context === 'function') {
      callback = context;
      context = undefined;
    }
    if (!isGrader && getEnvBool('PROMPTFOO_DISABLE_TEMPLATING')) {
      if (callback) {
        callback(null, template);
        return;
      }
      return template;
    }
    return renderString(template, { env: templateEnv, ...context }, callback);
  }) as typeof env.renderString;

  env.addFilter('load', function (str) {
    return JSON.parse(str);
  });

  if (filters) {
    for (const [name, filter] of Object.entries(filters)) {
      env.addFilter(name, filter);
    }
  }
  return env;
}

function getAstLookupSegment(val: NunjucksAstNode): string | undefined {
  if (val.typename === 'Literal') {
    const value = val.value;
    if (typeof value === 'string') {
      return /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(value)
        ? `.${value}`
        : `[${JSON.stringify(value)}]`;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return `[${String(value)}]`;
    }
  }
  if (val.typename === 'Symbol' && typeof val.value === 'string') {
    return `[${val.value}]`;
  }
  return undefined;
}

function collectAstSignatureVariables(
  argsNode: unknown,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): Set<string> {
  const scope = new Set(boundSymbols);
  if (!isNunjucksAstNode(argsNode) || !Array.isArray(argsNode.children)) {
    return scope;
  }

  for (const child of argsNode.children) {
    const plainName = getSymbolName(child);
    if (plainName) {
      scope.add(plainName);
      continue;
    }
    if (
      isNunjucksAstNode(child) &&
      child.typename === 'KeywordArgs' &&
      Array.isArray(child.children)
    ) {
      for (const pair of child.children) {
        if (!isNunjucksAstNode(pair) || pair.typename !== 'Pair') {
          continue;
        }
        collectAstTemplateVariables(pair.value, scope, variables, { field: 'value', node: pair });
        const keywordName = getSymbolName(pair.key);
        if (keywordName) {
          scope.add(keywordName);
        }
      }
      continue;
    }
    collectAstTemplateVariables(child, scope, variables, {
      field: 'children',
      node: argsNode,
    });
  }
  return scope;
}

function collectAstNodeListVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  if (!Array.isArray(node.children)) {
    return;
  }

  const scope = new Set(boundSymbols);
  for (const child of node.children) {
    collectAstTemplateVariables(child, scope, variables, { field: 'children', node });
    if (!isNunjucksAstNode(child)) {
      continue;
    }
    if (child.typename === 'Set') {
      addBindingNamesInPlace(scope, child.targets);
    } else if (child.typename === 'Macro') {
      addBindingNamesInPlace(scope, child.name);
    } else if (child.typename === 'Import') {
      addBindingNamesInPlace(scope, child.target);
    } else if (child.typename === 'FromImport') {
      addNamesInPlace(scope, collectFromImportBindingNames(child.names));
    }
  }
}

function collectAstLookupVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  const segments: string[] = [];
  const dependencies = new Set<string>();
  let current: unknown = node;
  let pathable = true;

  while (isNunjucksAstNode(current) && current.typename === 'LookupVal') {
    const val = current.val;
    const segment = isNunjucksAstNode(val) ? getAstLookupSegment(val) : undefined;
    if (segment) {
      segments.push(segment);
      if (
        isNunjucksAstNode(val) &&
        val.typename === 'Symbol' &&
        typeof val.value === 'string' &&
        !boundSymbols.has(val.value)
      ) {
        dependencies.add(val.value);
      }
    } else {
      pathable = false;
      if (isNunjucksAstNode(val)) {
        collectAstTemplateVariables(val, boundSymbols, dependencies, {
          field: 'val',
          node: current,
        });
      }
    }
    current = current.target;
  }

  let basePath: string | undefined;
  if (
    isNunjucksAstNode(current) &&
    current.typename === 'Symbol' &&
    typeof current.value === 'string'
  ) {
    if (boundSymbols.has(current.value)) {
      pathable = false;
    } else {
      basePath = current.value;
    }
  } else {
    pathable = false;
    if (isNunjucksAstNode(current)) {
      collectAstTemplateVariables(current, boundSymbols, dependencies);
    }
  }

  if (pathable && basePath) {
    variables.add(`${basePath}${segments.reverse().join('')}`);
  } else if (basePath) {
    variables.add(basePath);
  }
  for (const dependency of dependencies) {
    variables.add(dependency);
  }
}

function collectAstIsVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  collectAstTemplateVariables(node.left, boundSymbols, variables, { field: 'left', node });
  const right = node.right;
  if (isNunjucksAstNode(right) && right.typename === 'FunCall') {
    collectAstTemplateVariables(right.args, boundSymbols, variables, {
      field: 'args',
      node: right,
    });
  } else if (isNunjucksAstNode(right) && right.typename !== 'Symbol') {
    collectAstTemplateVariables(right, boundSymbols, variables, { field: 'right', node });
  }
}

function collectAstForVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  collectAstTemplateVariables(node.arr, boundSymbols, variables, { field: 'arr', node });
  const loopScope = addLoopBindingNames(boundSymbols, node.name);
  collectAstTemplateVariables(node.body, loopScope, variables, { field: 'body', node });
  collectAstTemplateVariables(node.else_, boundSymbols, variables, { field: 'else_', node });
}

function collectAstFilterVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  const filterFrames: { argsNode: NunjucksAstNode; children: readonly unknown[] }[] = [];
  let current: unknown = node;
  while (isNunjucksAstNode(current) && current.typename === 'Filter') {
    const argsNode = current.args;
    if (
      !isNunjucksAstNode(argsNode) ||
      !Array.isArray(argsNode.children) ||
      argsNode.children.length === 0
    ) {
      return;
    }
    filterFrames.push({ argsNode, children: argsNode.children });
    current = argsNode.children[0];
  }

  const innermostArgs = filterFrames[filterFrames.length - 1].argsNode;
  collectAstTemplateVariables(current, boundSymbols, variables, {
    field: 'children',
    node: innermostArgs,
  });
  for (let index = filterFrames.length - 1; index >= 0; index--) {
    const { argsNode, children } = filterFrames[index];
    for (let childIndex = 1; childIndex < children.length; childIndex++) {
      collectAstTemplateVariables(children[childIndex], boundSymbols, variables, {
        field: 'children',
        node: argsNode,
      });
    }
  }
}

function collectAstScopedBodyVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
  extraBinding?: string,
): void {
  const scope = collectAstSignatureVariables(node.args, boundSymbols, variables);
  if (extraBinding) {
    scope.add(extraBinding);
  }
  collectAstTemplateVariables(node.body, scope, variables, { field: 'body', node });
}

function isAstCollectionSpecializedNode(node: NunjucksAstNode): boolean {
  return (
    node.typename === 'Root' ||
    node.typename === 'NodeList' ||
    node.typename === 'LookupVal' ||
    node.typename === 'Filter' ||
    node.typename === 'Is' ||
    isForLikeNode(node) ||
    node.typename === 'Set' ||
    node.typename === 'Macro' ||
    node.typename === 'Caller' ||
    node.typename === 'Block' ||
    node.typename === 'Import' ||
    node.typename === 'FromImport'
  );
}

function collectAstGenericVariables(
  node: NunjucksAstNode,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
): void {
  const stack: AstTraversalTask[] = [];
  pushAstFieldTasks(stack, node);
  while (stack.length > 0) {
    const { node: current, parent } = stack.pop()!;
    if (current.typename === 'Literal' || current.typename === 'TemplateData') {
      continue;
    }
    if (current.typename === 'Symbol') {
      if (
        typeof current.value === 'string' &&
        !boundSymbols.has(current.value) &&
        !isNonReferenceSymbol(parent)
      ) {
        variables.add(current.value);
      }
      continue;
    }
    if (isAstCollectionSpecializedNode(current)) {
      collectAstTemplateVariables(current, boundSymbols, variables, parent);
      continue;
    }
    pushAstFieldTasks(stack, current);
  }
}

function collectAstTemplateVariables(
  node: unknown,
  boundSymbols: ReadonlySet<string>,
  variables: Set<string>,
  parent?: NunjucksParentContext,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectAstTemplateVariables(item, boundSymbols, variables, parent);
    }
    return;
  }
  if (!isNunjucksAstNode(node)) {
    return;
  }
  if (node.typename === 'Literal' || node.typename === 'TemplateData') {
    return;
  }
  if (node.typename === 'Symbol') {
    if (
      typeof node.value === 'string' &&
      !boundSymbols.has(node.value) &&
      !isNonReferenceSymbol(parent)
    ) {
      variables.add(node.value);
    }
    return;
  }
  if (node.typename === 'Root' || node.typename === 'NodeList') {
    collectAstNodeListVariables(node, boundSymbols, variables);
    return;
  }
  if (node.typename === 'LookupVal') {
    collectAstLookupVariables(node, boundSymbols, variables);
    return;
  }
  if (node.typename === 'Filter') {
    collectAstFilterVariables(node, boundSymbols, variables);
    return;
  }
  if (node.typename === 'Is') {
    collectAstIsVariables(node, boundSymbols, variables);
    return;
  }
  if (isForLikeNode(node)) {
    collectAstForVariables(node, boundSymbols, variables);
    return;
  }
  if (node.typename === 'Set') {
    collectAstTemplateVariables(node.value, boundSymbols, variables, { field: 'value', node });
    collectAstTemplateVariables(node.body, boundSymbols, variables, { field: 'body', node });
    return;
  }
  if (node.typename === 'Macro') {
    collectAstScopedBodyVariables(node, boundSymbols, variables, getSymbolName(node.name));
    return;
  }
  if (node.typename === 'Caller') {
    collectAstScopedBodyVariables(node, boundSymbols, variables);
    return;
  }
  if (node.typename === 'Block') {
    collectAstTemplateVariables(node.body, boundSymbols, variables, { field: 'body', node });
    return;
  }
  if (node.typename === 'Import' || node.typename === 'FromImport') {
    collectAstTemplateVariables(node.template, boundSymbols, variables, {
      field: 'template',
      node,
    });
    return;
  }

  collectAstGenericVariables(node, boundSymbols, variables);
}

function extractVariablesFromTemplateWithRegex(template: string): string[] {
  const variableSet = new Set<string>();
  const regex =
    /\{\{[\s]*([^{}\s|]+)[\s]*(?:\|[^}]+)?\}\}|\{%[\s]*(?:if|for)[\s]+([^{}\s]+)[\s]*.*?%\}/g;
  const commentRegex = /\{#[\s\S]*?#\}/g;

  // Whitespace controls affect rendered spacing, not variable identity.
  template = template.replace(commentRegex, '').replace(/(\{\{|\{%)-|-(\}\}|%\})/g, '$1$2');

  let match;
  while ((match = regex.exec(template)) !== null) {
    const variable = match[1] || match[2];
    if (variable) {
      variableSet.add(variable);
    }
  }

  const forLoopRegex =
    /\{%[\s]*for[\s]+(\p{ID_Continue}+)[\s]+in[\s]+([\p{ID_Start}_][\p{ID_Continue}]*(?:(?:\.[\p{ID_Start}_][\p{ID_Continue}]*)|(?:\[[^\]]*\]))*)[\s]*%\}/gu;
  while ((match = forLoopRegex.exec(template)) !== null) {
    variableSet.delete(match[1]);
    variableSet.add(match[2]);
  }

  return Array.from(variableSet);
}

/**
 * Parse Nunjucks template to extract variables.
 * @param template - The Nunjucks template string.
 * @returns An array of variables used in the template.
 */
export function extractVariablesFromTemplate(template: string): string[] {
  const parseResult = parseNunjucksTemplate(template);
  if (!parseResult.ok) {
    return extractVariablesFromTemplateWithRegex(template);
  }

  const variables = new Set<string>();
  collectAstTemplateVariables(parseResult.ast, new Set(), variables, {
    field: 'children',
    node: parseResult.ast,
  });
  return Array.from(variables);
}

/**
 * Extract variables from multiple Nunjucks templates.
 * @param templates - An array of Nunjucks template strings.
 * @returns An array of variables used in the templates.
 */
export function extractVariablesFromTemplates(templates: string[]): string[] {
  const variableSet = new Set<string>();
  for (const template of templates) {
    const variables = extractVariablesFromTemplate(template);
    variables.forEach((variable) => variableSet.add(variable));
  }
  return Array.from(variableSet);
}

const TEMPLATE_GLOBAL_ROOTS = new Set(['env', '_conversation', 'range', 'cycler', 'joiner']);
const TEMPLATE_RENDERER_GLOBAL_ROOTS = new Set(['env', 'range', 'cycler', 'joiner']);

/**
 * Check whether a template variable name is rooted at a rendering global
 * or promptfoo runtime variable rather than a user-supplied prompt variable.
 */
export function isTemplateGlobalVariable(variableName: string): boolean {
  const root = /^[\p{ID_Start}_][\p{ID_Continue}]*/u.exec(variableName)?.[0];
  return root !== undefined && TEMPLATE_GLOBAL_ROOTS.has(root);
}

/**
 * Check whether a template variable name is rooted at a global that the
 * renderer always provides, so it is safe to evaluate during pre-rendering.
 */
export function isTemplateRendererGlobalVariable(variableName: string): boolean {
  const root = /^[\p{ID_Start}_][\p{ID_Continue}]*/u.exec(variableName)?.[0];
  return root !== undefined && TEMPLATE_RENDERER_GLOBAL_ROOTS.has(root);
}

/**
 * Detailed result for {@link analyzeTemplateReference}. `parsed` is `false`
 * only when the Nunjucks parser threw or its private export is missing; in
 * that case `referenced` is set conservatively from a textual substring check
 * so callers can preserve the old substring-match safety envelope without
 * memoizing a parse failure.
 */
export type TemplateReferenceResult = {
  referenced: boolean;
  parsed: boolean;
};

/**
 * Classify whether a template references `variableName` as a real Nunjucks
 * expression symbol, and surface whether the template parsed successfully.
 *
 * Callers that cache results should avoid caching when `parsed` is `false`,
 * otherwise a transient parse failure would poison the cache for the lifetime
 * of the process.
 */
export function analyzeTemplateReference(
  template: string,
  variableName: string,
): TemplateReferenceResult {
  if (!variableName || !template.includes(variableName)) {
    return { referenced: false, parsed: true };
  }

  const parseResult = parseNunjucksTemplate(template);
  if (!parseResult.ok) {
    return { referenced: true, parsed: false };
  }
  return {
    referenced: astReferencesVariable(parseResult.ast, variableName),
    parsed: true,
  };
}

/**
 * Check whether a Nunjucks template references a variable as a real expression
 * symbol (not a string literal, comment, object key, filter/test name, property
 * access, macro/for/set binding, or `{% import %}` alias).
 *
 * If parsing fails, returns `true` whenever the template textually contains
 * `variableName`. This preserves the safety envelope of the old substring-based
 * check so callers that gate serial-only behavior on this result do not
 * silently downgrade to parallel execution when a template is malformed.
 */
export function templateReferencesVariable(template: string, variableName: string): boolean {
  return analyzeTemplateReference(template, variableName).referenced;
}
