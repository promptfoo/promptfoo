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

type FreeSymbolVisitor = (
  symbolName: string,
  node: NunjucksAstNode,
  parent?: NunjucksParentContext,
) => boolean;

function astNodeListVisitsFreeSymbol(
  nodes: readonly unknown[],
  visitFreeSymbol: FreeSymbolVisitor,
  parent: NunjucksParentContext,
  boundSymbols: ReadonlySet<string>,
): boolean {
  let scope = new Set(boundSymbols);
  for (const item of nodes) {
    if (!isNunjucksAstNode(item)) {
      continue;
    }
    if (astVisitsFreeSymbol(item, visitFreeSymbol, parent, scope)) {
      return true;
    }
    if (item.typename === 'Set') {
      scope = addBindingNames(scope, item.targets);
    } else if (item.typename === 'Macro') {
      scope = addBindingNames(scope, item.name);
    } else if (item.typename === 'Import') {
      scope = addBindingNames(scope, item.target);
    } else if (item.typename === 'FromImport') {
      scope = addNamesToScope(scope, collectFromImportBindingNames(item.names));
    }
  }
  return false;
}

function astChildVisitsFreeSymbol(
  node: NunjucksAstNode,
  field: string,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const child = node[field];
  if (Array.isArray(child)) {
    return child.some(
      (item) =>
        isNunjucksAstNode(item) &&
        astVisitsFreeSymbol(item, visitFreeSymbol, { field, node }, boundSymbols),
    );
  }
  return (
    isNunjucksAstNode(child) &&
    astVisitsFreeSymbol(child, visitFreeSymbol, { field, node }, boundSymbols)
  );
}

function isForLikeNode(node: NunjucksAstNode): boolean {
  return node.typename === 'For' || node.typename === 'AsyncEach' || node.typename === 'AsyncAll';
}

function forLikeNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const loopScope = addBindingNames(boundSymbols, node.name);
  return (
    astChildVisitsFreeSymbol(node, 'arr', visitFreeSymbol, boundSymbols) ||
    astChildVisitsFreeSymbol(node, 'body', visitFreeSymbol, loopScope) ||
    astChildVisitsFreeSymbol(node, 'else_', visitFreeSymbol, boundSymbols)
  );
}

/**
 * Walk a Nunjucks macro/caller signature left-to-right. Positional args and
 * earlier keyword defaults are visible to later defaults, but the current
 * keyword is not bound until its own default value has been evaluated.
 */
function analyzeSignatureArgs(
  argsNode: unknown,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): { paramNames: string[]; stopped: boolean } {
  const paramNames: string[] = [];
  if (!isNunjucksAstNode(argsNode) || !Array.isArray(argsNode.children)) {
    return { paramNames, stopped: false };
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
          astChildVisitsFreeSymbol(pair, 'value', visitFreeSymbol, defaultScope)
        ) {
          return { paramNames, stopped: true };
        }
        if (keywordParamName) {
          paramNames.push(keywordParamName);
          defaultScope.add(keywordParamName);
        }
      }
      continue;
    }
    if (
      astVisitsFreeSymbol(
        child,
        visitFreeSymbol,
        { field: 'children', node: argsNode },
        defaultScope,
      )
    ) {
      return { paramNames, stopped: true };
    }
  }

  return { paramNames, stopped: false };
}

function macroNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const { paramNames, stopped } = analyzeSignatureArgs(node.args, visitFreeSymbol, boundSymbols);
  if (stopped) {
    return true;
  }

  // Walk the body with the full macro scope (outer + param names + macro name).
  const macroScope = addNamesToScope(boundSymbols, paramNames);
  const macroName = getSymbolName(node.name);
  if (macroName) {
    macroScope.add(macroName);
  }
  return astChildVisitsFreeSymbol(node, 'body', visitFreeSymbol, macroScope);
}

function isNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  if (astChildVisitsFreeSymbol(node, 'left', visitFreeSymbol, boundSymbols)) {
    return true;
  }

  const right = node.right;
  if (!isNunjucksAstNode(right)) {
    return false;
  }

  if (right.typename === 'FunCall') {
    return astChildVisitsFreeSymbol(right, 'args', visitFreeSymbol, boundSymbols);
  }

  return (
    right.typename !== 'Symbol' &&
    astVisitsFreeSymbol(right, visitFreeSymbol, { field: 'right', node }, boundSymbols)
  );
}

function setNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  return (
    astChildVisitsFreeSymbol(node, 'value', visitFreeSymbol, boundSymbols) ||
    astChildVisitsFreeSymbol(node, 'body', visitFreeSymbol, boundSymbols)
  );
}

function fromImportNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  // `{% from template import a, b as c %}` — the template expression may
  // reference variables, but the `names` list introduces local bindings
  // (both plain and aliased) and must never be walked as references.
  return astChildVisitsFreeSymbol(node, 'template', visitFreeSymbol, boundSymbols);
}

function blockNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  // `{% block name %}...{% endblock %}` — `name` is a template-inheritance
  // label, not a variable reference. Only the body can reference variables.
  return astChildVisitsFreeSymbol(node, 'body', visitFreeSymbol, boundSymbols);
}

function callerNodeVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  const { paramNames, stopped } = analyzeSignatureArgs(node.args, visitFreeSymbol, boundSymbols);
  if (stopped) {
    return true;
  }

  const callerScope = addNamesToScope(boundSymbols, paramNames);
  return astChildVisitsFreeSymbol(node, 'body', visitFreeSymbol, callerScope);
}

function astFieldsVisitFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  boundSymbols: ReadonlySet<string>,
): boolean {
  return (node.fields ?? []).some((field) =>
    astChildVisitsFreeSymbol(node, field, visitFreeSymbol, boundSymbols),
  );
}

function astVisitsFreeSymbol(
  node: NunjucksAstNode,
  visitFreeSymbol: FreeSymbolVisitor,
  parent?: NunjucksParentContext,
  boundSymbols: ReadonlySet<string> = new Set(),
): boolean {
  if (node.typename === 'Symbol' && typeof node.value === 'string') {
    if (!boundSymbols.has(node.value) && !isNonReferenceSymbol(parent)) {
      return visitFreeSymbol(node.value, node, parent);
    }
    return false;
  }

  if ((node.typename === 'Root' || node.typename === 'NodeList') && Array.isArray(node.children)) {
    return astNodeListVisitsFreeSymbol(
      node.children,
      visitFreeSymbol,
      { field: 'children', node },
      boundSymbols,
    );
  }

  if (isForLikeNode(node)) {
    return forLikeNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'Macro') {
    return macroNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'Is') {
    return isNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'Set') {
    return setNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'FromImport') {
    return fromImportNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'Block') {
    return blockNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  if (node.typename === 'Caller') {
    return callerNodeVisitsFreeSymbol(node, visitFreeSymbol, boundSymbols);
  }

  return astFieldsVisitFreeSymbol(node, visitFreeSymbol, boundSymbols);
}

function astReferencesVariable(node: NunjucksAstNode, variableName: string): boolean {
  return astVisitsFreeSymbol(node, (symbolName) => symbolName === variableName);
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

/**
 * Parse Nunjucks template to extract variables.
 * @param template - The Nunjucks template string.
 * @returns An array of variables used in the template.
 */
export function extractVariablesFromTemplate(template: string): string[] {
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
      // Split by dot and add only the full path
      variableSet.add(variable);
    }
  }

  // Handle for loops separately
  const forLoopRegex = /\{%[\s]*for[\s]+(\p{ID_Continue}+)[\s]+in[\s]+(\p{ID_Continue}+)[\s]*%\}/gu;
  while ((match = forLoopRegex.exec(template)) !== null) {
    variableSet.delete(match[1]); // Remove loop variable
    variableSet.add(match[2]); // Add the iterated variable
  }

  return Array.from(variableSet);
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

export type TemplateFreeSymbolAnalysis = {
  referenced: Set<string>;
  freeOutputOffsets: Set<number>;
};

function computeLineStarts(template: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < template.length; i += 1) {
    if (template.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
  }
  return lineStarts;
}

/**
 * Parse a Nunjucks template once and collect all free (unbound) variable
 * symbols plus the character offsets of free `{{ ... }}` Output nodes.
 * Returns `null` when parsing fails so callers can fall back conservatively.
 */
export function collectTemplateFreeSymbols(template: string): TemplateFreeSymbolAnalysis | null {
  const parseResult = parseNunjucksTemplate(template);
  if (!parseResult.ok) {
    return null;
  }
  const referenced = new Set<string>();
  const freeOutputOffsets = new Set<number>();
  let lineStarts: number[] | undefined;
  astVisitsFreeSymbol(parseResult.ast, (symbolName, _node, parent) => {
    referenced.add(symbolName);
    if (
      parent?.node.typename === 'Output' &&
      typeof parent.node.lineno === 'number' &&
      typeof parent.node.colno === 'number'
    ) {
      lineStarts ??= computeLineStarts(template);
      const lineStart = lineStarts[parent.node.lineno];
      if (lineStart !== undefined) {
        freeOutputOffsets.add(lineStart + parent.node.colno);
      }
    }
    return false;
  });
  return { referenced, freeOutputOffsets };
}
