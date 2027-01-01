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

function astNodeListReferencesVariable(
  nodes: readonly unknown[],
  variableName: string,
  parent: NunjucksParentContext,
  boundSymbols: ReadonlySet<string>,
): boolean {
  let scope = new Set(boundSymbols);
  for (const item of nodes) {
    if (!isNunjucksAstNode(item)) {
      continue;
    }
    if (astReferencesVariable(item, variableName, parent, scope)) {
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
  const loopScope = addBindingNames(boundSymbols, node.name);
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

function astFieldsReferenceVariable(
  node: NunjucksAstNode,
  variableName: string,
  boundSymbols: ReadonlySet<string>,
): boolean {
  return (node.fields ?? []).some((field) =>
    astChildReferencesVariable(node, field, variableName, boundSymbols),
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

/**
 * Parse Nunjucks template to extract variables.
 * @param template - The Nunjucks template string.
 * @returns An array of variables used in the template.
 */
export function extractVariablesFromTemplate(template: string): string[] {
  // Track comment regions {# #} to exclude variables inside comments
  const commentRegions: { start: number; end: number }[] = [];
  let commentSearchStart = 0;
  while (true) {
    const commentStart = template.indexOf('{#', commentSearchStart);
    if (commentStart === -1) {
      break;
    }
    const commentEnd = template.indexOf('#}', commentStart + 2);
    if (commentEnd === -1) {
      break;
    }
    commentRegions.push({ start: commentStart, end: commentEnd + 2 });
    commentSearchStart = commentEnd + 2;
  }

  // Step 1: Find ALL for loops with their vars, iterables, and positions
  // Use flexible whitespace matching: {%for %}, {% for %}, {%  for %}, {%- for %} etc.
  const loops: { vars: Set<string>; iterable: string; start: number; end: number }[] = [];
  let searchStart = 0;
  let loopCommentCursor = 0;

  while (true) {
    // Match {%for %}, {% for %}, {%  for %} etc. by finding {% and then "for"
    const tagStart = template.indexOf('{%', searchStart);
    if (tagStart === -1) {
      break;
    }

    // Skip tags inside {# #} comment regions. commentRegions are sorted by start
    // position, so a monotonic cursor advances through them without rescanning
    // ranges it has already passed.
    while (
      loopCommentCursor < commentRegions.length &&
      commentRegions[loopCommentCursor].end <= tagStart
    ) {
      loopCommentCursor++;
    }
    const loopComment = commentRegions[loopCommentCursor];
    if (loopComment && tagStart >= loopComment.start && tagStart < loopComment.end) {
      searchStart = loopComment.end;
      continue;
    }

    // Find "for" after the opening tag
    const forIdx = template.indexOf('for', tagStart + 2);
    if (forIdx === -1) {
      searchStart = tagStart + 1;
      continue;
    }
    // Require that "for" is the tag's opening keyword: characters between {% and for
    // must be only whitespace (optionally starting with a whitespace-control dash)
    const between = template.substring(tagStart + 2, forIdx);
    if (!/^-?\s*$/.test(between)) {
      searchStart = tagStart + 1;
      continue;
    }

    // Expect "in" after "for"
    const inIdx = template.indexOf(' in ', forIdx + 3);
    if (inIdx === -1) {
      searchStart = forIdx + 1;
      continue;
    }

    // Extract loop variable names between "for" and "in"
    const varsBeforeIn = template.substring(forIdx + 3, inIdx).trim();
    const loopVars = new Set<string>();
    if (varsBeforeIn) {
      const parts = varsBeforeIn.split(',');
      for (const p of parts) {
        const t = p.trim();
        if (t) {
          loopVars.add(t);
        }
      }
    }

    // Extract iterable after "in" until "%}", ignoring an optional whitespace-control dash
    const afterIn = inIdx + 4;
    const endIdx = template.indexOf('%}', afterIn);
    if (endIdx === -1) {
      searchStart = forIdx + 1;
      continue;
    }
    const iterable = template.substring(afterIn, endIdx).trim().replace(/-$/, '').trim();

    // Track the position: start is the {% position, end is after %}
    loops.push({ vars: loopVars, iterable, start: tagStart, end: endIdx + 2 });

    searchStart = endIdx + 2;
  }

  // Step 2: Collect variables with their source offsets so the result stays in
  // discovery order (first appearance in the template).
  const candidates: { pos: number; name: string }[] = [];
  for (const loop of loops) {
    if (loop.iterable) {
      candidates.push({ pos: loop.start, name: loop.iterable });
    }
  }

  const isLoopBoundInScope = (variable: string, pos: number): boolean =>
    loops.some((loop) => loop.vars.has(variable) && pos > loop.start);

  // Step 3: Extract {{ var }} variables with scope-aware suppression
  // Skip variables inside {# #} comment blocks
  const doubleBraceRegex = /\{\{-?[\s]*([^{}\s|]+)[\s]*-?(?:\|[^}]+)?-?\}\}/g;
  let match;
  let braceCommentCursor = 0;
  while ((match = doubleBraceRegex.exec(template)) !== null) {
    const variable = match[1];
    const varPos = match.index;

    // Skip if this {{ var }} is inside a comment block
    while (
      braceCommentCursor < commentRegions.length &&
      commentRegions[braceCommentCursor].end <= varPos
    ) {
      braceCommentCursor++;
    }
    const braceComment = commentRegions[braceCommentCursor];
    if (braceComment && varPos >= braceComment.start && varPos < braceComment.end) {
      continue;
    }

    // Suppress references to loop-bound variables after the loop that binds them
    if (isLoopBoundInScope(variable, varPos)) {
      continue;
    }

    candidates.push({ pos: varPos, name: variable });
  }

  // Step 4: Extract variables from {% %} control structures
  // Such as {% if var %}, {% unless var %} -- NOT {% set %}
  // Variables from {% set %} are assignments, not references
  // Exclude conditional references that are bound in the current scope
  // e.g., {% for item in values %}{% if item %}{{ item }}{% endif %}{% endfor %}
  // should not add 'item' since it's a loop-bound variable
  // Accept dotted paths like profile.active, data.items, etc.
  const controlVarRegex = /\{%-?\s*(?:if|unless)\s+([^%]+?)\s*-?%\}/g;
  let controlMatch;
  let controlCommentCursor = 0;
  while ((controlMatch = controlVarRegex.exec(template)) !== null) {
    const variable = controlMatch[1].trim();
    const controlPos = controlMatch.index;

    // Only accept a plain identifier or dotted path (not a complex expression)
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$.]*$/.test(variable)) {
      continue;
    }

    // Skip conditionals inside {# #} comment blocks
    while (
      controlCommentCursor < commentRegions.length &&
      commentRegions[controlCommentCursor].end <= controlPos
    ) {
      controlCommentCursor++;
    }
    const controlComment = commentRegions[controlCommentCursor];
    if (controlComment && controlPos >= controlComment.start && controlPos < controlComment.end) {
      continue;
    }

    // Suppress references to loop-bound variables after the loop that binds them
    if (isLoopBoundInScope(variable, controlPos)) {
      continue;
    }

    candidates.push({ pos: controlPos, name: variable });
  }

  // Step 5: Emit candidates in discovery order
  candidates.sort((a, b) => a.pos - b.pos);
  const variableSet = new Set<string>();
  for (const candidate of candidates) {
    variableSet.add(candidate.name);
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
