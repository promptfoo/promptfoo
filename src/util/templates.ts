import nunjucks from 'nunjucks';
import { getEnvBool, getEnvOverrides, isTemplateProcessEnvDisabled } from '../envars';
import logger from '../logger';

import type { NunjucksFilterMap } from '../types/index';

type NunjucksAstNode = {
  fields?: readonly string[];
  typename?: string;
  lineno?: number;
  colno?: number;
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

// Each block owns just its bindings. Sibling loops can share a large outer scope.
class SymbolScope {
  private readonly names = new Set<string>();

  constructor(private readonly parent?: SymbolScope) {}

  add(...names: string[]) {
    for (const name of names) {
      this.names.add(name);
    }
  }

  has(name: string): boolean {
    return this.names.has(name) || !!this.parent?.has(name);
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

type SymbolMatcher = (name: string, node: NunjucksAstNode) => boolean;

function astNodeListReferencesVariable(
  nodes: readonly unknown[],
  matches: SymbolMatcher,
  parent: NunjucksParentContext,
  boundSymbols: SymbolScope,
): boolean {
  const scope = new SymbolScope(boundSymbols);
  for (const item of nodes) {
    if (!isNunjucksAstNode(item)) {
      continue;
    }
    if (astReferencesVariable(item, matches, parent, scope)) {
      return true;
    }
    if (item.typename === 'Set') {
      scope.add(...collectBindingNames(item.targets));
    } else if (item.typename === 'Macro') {
      scope.add(...collectBindingNames(item.name));
    } else if (item.typename === 'Import') {
      scope.add(...collectBindingNames(item.target));
    } else if (item.typename === 'FromImport') {
      scope.add(...collectFromImportBindingNames(item.names));
    }
  }
  return false;
}

function astChildReferencesVariable(
  node: NunjucksAstNode,
  field: string,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  const child = node[field];
  if (Array.isArray(child)) {
    return child.some(
      (item) =>
        isNunjucksAstNode(item) &&
        astReferencesVariable(item, matches, { field, node }, boundSymbols),
    );
  }
  return (
    isNunjucksAstNode(child) && astReferencesVariable(child, matches, { field, node }, boundSymbols)
  );
}

function isForLikeNode(node: NunjucksAstNode): boolean {
  return node.typename === 'For' || node.typename === 'AsyncEach' || node.typename === 'AsyncAll';
}

function forLikeNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  const loopScope = new SymbolScope(boundSymbols);
  loopScope.add(...collectBindingNames(node.name));
  loopScope.add('loop');
  return (
    astChildReferencesVariable(node, 'arr', matches, boundSymbols) ||
    astChildReferencesVariable(node, 'body', matches, loopScope) ||
    astChildReferencesVariable(node, 'else_', matches, boundSymbols)
  );
}

/**
 * Walk a Nunjucks macro/caller signature left-to-right. Positional args and
 * earlier keyword defaults are visible to later defaults, but the current
 * keyword is not bound until its own default value has been evaluated.
 */
function analyzeSignatureArgs(
  argsNode: unknown,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): { paramNames: string[]; referencesVariable: boolean } {
  const paramNames: string[] = [];
  if (!isNunjucksAstNode(argsNode) || !Array.isArray(argsNode.children)) {
    return { paramNames, referencesVariable: false };
  }

  const defaultScope = new SymbolScope(boundSymbols);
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
          astChildReferencesVariable(pair, 'value', matches, defaultScope)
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
      astReferencesVariable(child, matches, { field: 'children', node: argsNode }, defaultScope)
    ) {
      return { paramNames, referencesVariable: true };
    }
  }

  return { paramNames, referencesVariable: false };
}

function macroNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  const { paramNames, referencesVariable } = analyzeSignatureArgs(node.args, matches, boundSymbols);
  if (referencesVariable) {
    return true;
  }

  // Walk the body with the full macro scope (outer + param names + macro name).
  const macroScope = new SymbolScope(boundSymbols);
  macroScope.add(...paramNames);
  const macroName = getSymbolName(node.name);
  if (macroName) {
    macroScope.add(macroName);
  }
  return astChildReferencesVariable(node, 'body', matches, macroScope);
}

function isNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  if (astChildReferencesVariable(node, 'left', matches, boundSymbols)) {
    return true;
  }

  const right = node.right;
  if (!isNunjucksAstNode(right)) {
    return false;
  }

  if (right.typename === 'FunCall') {
    return astChildReferencesVariable(right, 'args', matches, boundSymbols);
  }

  return (
    right.typename !== 'Symbol' &&
    astReferencesVariable(right, matches, { field: 'right', node }, boundSymbols)
  );
}

function setNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  return (
    astChildReferencesVariable(node, 'value', matches, boundSymbols) ||
    astChildReferencesVariable(node, 'body', matches, boundSymbols)
  );
}

function fromImportNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  // `{% from template import a, b as c %}` — the template expression may
  // reference variables, but the `names` list introduces local bindings
  // (both plain and aliased) and must never be walked as references.
  return astChildReferencesVariable(node, 'template', matches, boundSymbols);
}

function blockNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  // `{% block name %}...{% endblock %}` — `name` is a template-inheritance
  // label, not a variable reference. Only the body can reference variables.
  return astChildReferencesVariable(node, 'body', matches, boundSymbols);
}

function callerNodeReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  const { paramNames, referencesVariable } = analyzeSignatureArgs(node.args, matches, boundSymbols);
  if (referencesVariable) {
    return true;
  }

  const callerScope = new SymbolScope(boundSymbols);
  callerScope.add(...paramNames);
  return astChildReferencesVariable(node, 'body', matches, callerScope);
}

function astFieldsReferenceVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  boundSymbols: SymbolScope,
): boolean {
  // Nunjucks lists the condition before the body, opposite their order in the source.
  const fields = node.typename === 'InlineIf' ? ['body', 'cond', 'else_'] : node.fields;
  return (fields ?? []).some((field) =>
    astChildReferencesVariable(node, field, matches, boundSymbols),
  );
}

function astReferencesVariable(
  node: NunjucksAstNode,
  matches: SymbolMatcher,
  parent?: NunjucksParentContext,
  boundSymbols = new SymbolScope(),
): boolean {
  if (node.typename === 'Symbol' && typeof node.value === 'string') {
    return (
      !boundSymbols.has(node.value) && !isNonReferenceSymbol(parent) && matches(node.value, node)
    );
  }

  if ((node.typename === 'Root' || node.typename === 'NodeList') && Array.isArray(node.children)) {
    return astNodeListReferencesVariable(
      node.children,
      matches,
      { field: 'children', node },
      boundSymbols,
    );
  }

  if (isForLikeNode(node)) {
    return forLikeNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'Macro') {
    return macroNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'Is') {
    return isNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'Set') {
    return setNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'FromImport') {
    return fromImportNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'Block') {
    return blockNodeReferencesVariable(node, matches, boundSymbols);
  }

  if (node.typename === 'Caller') {
    return callerNodeReferencesVariable(node, matches, boundSymbols);
  }

  return astFieldsReferenceVariable(node, matches, boundSymbols);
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

// Nunjucks only matches undashed tags of the raw block's own type inside raw text.
function findRawBlockEnd(template: string, start: number, tagName: string): number {
  const endTagName = `end${tagName}`;
  const tags = new RegExp(`\\{%\\s*(${tagName}|${endTagName})\\s*(?=%\\})%\\}`, 'g');
  tags.lastIndex = start;
  let depth = 1;
  for (let match = tags.exec(template); match; match = tags.exec(template)) {
    depth += match[1] === endTagName ? -1 : 1;
    if (depth === 0) {
      return match.index + match[0].length;
    }
  }
  return -1;
}

// Nunjucks scans the remainder repeatedly when a raw block lacks its closing tag.
// Tags inside comments, quoted strings, and raw text are not raw block boundaries.
// Indeterminate scans (for example, quotes inside regex literals) are treated as unsafe.
function findTagEnd(template: string, start: number, close: string): number {
  let end = start;
  let quote = '';
  while (end < template.length) {
    const char = template[end];
    if (quote) {
      if (char === '\\') {
        end += 2;
        continue;
      }
      if (char === quote) {
        quote = '';
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (template.startsWith(close, end)) {
      return end;
    }
    end += 1;
  }
  return -1;
}

function hasUnclosedRawBlock(template: string): boolean {
  let cursor = 0;
  while (cursor < template.length) {
    const tagStart = template.indexOf('{', cursor);
    if (tagStart === -1) {
      return false;
    }
    const delimiter = template.slice(tagStart, tagStart + 2);
    if (delimiter === '{#') {
      const commentEnd = template.indexOf('#}', tagStart + 2);
      if (commentEnd === -1) {
        return true;
      }
      cursor = commentEnd + 2;
      continue;
    }
    if (delimiter !== '{%' && delimiter !== '{{') {
      cursor = tagStart + 1;
      continue;
    }
    const end = findTagEnd(template, tagStart + 2, delimiter === '{%' ? '%}' : '}}');
    if (end === -1) {
      return true;
    }
    if (delimiter === '{%') {
      const tag = template
        .slice(tagStart + 2, end)
        .trim()
        .replace(/^-|-$/g, '')
        .trim();
      if (tag === 'raw' || tag === 'verbatim') {
        const rawEnd = findRawBlockEnd(template, end + 2, tag);
        if (rawEnd === -1) {
          return true;
        }
        cursor = rawEnd;
        continue;
      }
    }
    cursor = end + 2;
  }
  return false;
}

// Replaces leading trim dashes with spaces, preserving source offsets and raw block text.
// Left trim affects rendered text only, and skipping it avoids Nunjucks' quadratic
// whitespace scan on long text. Raw contents must stay verbatim so literal dashed tags
// do not become real raw delimiters during parsing.
function normalizeTrimMarkers(template: string): string {
  let normalized = '';
  let cursor = 0;
  while (cursor < template.length) {
    const tagStart = template.indexOf('{', cursor);
    if (tagStart === -1) {
      normalized += template.slice(cursor);
      break;
    }
    normalized += template.slice(cursor, tagStart);
    const delimiter = template.slice(tagStart, tagStart + 2);
    const hasTrimDash = template[tagStart + 2] === '-';
    if (delimiter === '{#') {
      const commentEnd = template.indexOf('#}', tagStart + 2);
      if (commentEnd === -1) {
        normalized += template.slice(tagStart);
        break;
      }
      const tagEnd = commentEnd + 2;
      normalized += delimiter;
      normalized += hasTrimDash
        ? ` ${template.slice(tagStart + 3, tagEnd)}`
        : template.slice(tagStart + 2, tagEnd);
      cursor = tagEnd;
      continue;
    }
    if (delimiter !== '{%' && delimiter !== '{{') {
      normalized += '{';
      cursor = tagStart + 1;
      continue;
    }
    const end = findTagEnd(template, tagStart + 2, delimiter === '{%' ? '%}' : '}}');
    if (end === -1) {
      normalized += template.slice(tagStart);
      break;
    }
    const tagEnd = end + 2;
    normalized += delimiter;
    normalized += hasTrimDash
      ? ` ${template.slice(tagStart + 3, tagEnd)}`
      : template.slice(tagStart + 2, tagEnd);
    cursor = tagEnd;
    if (delimiter === '{%') {
      const tag = template
        .slice(tagStart + 2, end)
        .trim()
        .replace(/^-|-$/g, '')
        .trim();
      if (tag === 'raw' || tag === 'verbatim') {
        const rawEnd = findRawBlockEnd(template, tagEnd, tag);
        if (rawEnd === -1) {
          normalized += template.slice(tagEnd);
          break;
        }
        normalized += template.slice(tagEnd, rawEnd);
        cursor = rawEnd;
      }
    }
  }
  return normalized;
}

/**
 * Parse Nunjucks template to extract variables.
 * @param template - The Nunjucks template string.
 * @returns An array of variables used in the template.
 */
export function extractVariablesFromTemplate(template: string): string[] {
  const variableSet = new Set<string>();
  // A loop introduces local names, including "loop" itself. Let Nunjucks
  // delimit their scope, including nested loops and the optional else branch.
  // Raw blocks also need the AST so their literal text is not read as variables.
  if (
    (/\{%-?\s*for\s/.test(template) || /\{%-?\s*(?:raw|verbatim)\b/.test(template)) &&
    !hasUnclosedRawBlock(template)
  ) {
    const parsed = parseNunjucksTemplate(normalizeTrimMarkers(template));
    if (parsed.ok) {
      try {
        const lines = template.split('\n');
        astReferencesVariable(parsed.ast, (name, node) => {
          // The AST represents both data.rows and data["rows"] as a lookup.
          // Keep the source spelling of static paths for dataset column names.
          const tail = lines[node.lineno ?? 0]?.slice((node.colno ?? 0) + name.length);
          // Dotted names may contain any non-delimiter, including emoji.
          const path = tail?.match(
            /^(?:\.[^\s()[\]{}%*+~/#,:|.<>=!-]+|\[\s*(?:\d+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*\])+/u,
          );
          variableSet.add(name + (path?.[0] ?? ''));
          return false;
        });
        return Array.from(variableSet);
      } catch (error) {
        // Deep lookup chains can parse successfully but exhaust the recursive walker.
        if (!(error instanceof RangeError)) {
          throw error;
        }
        variableSet.clear();
      }
    }
  }

  // Preserve best-effort extraction for partial templates and environments
  // where the private Nunjucks parser is unavailable.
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
    referenced: astReferencesVariable(parseResult.ast, (name) => name === variableName),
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
