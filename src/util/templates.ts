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

function getSymbolName(node: unknown): string | undefined {
  return isNunjucksAstNode(node) && node.typename === 'Symbol' && typeof node.value === 'string'
    ? node.value
    : undefined;
}

function childrenOf(node: unknown): NunjucksAstNode[] {
  return isNunjucksAstNode(node) && Array.isArray(node.children)
    ? node.children.filter(isNunjucksAstNode)
    : [];
}

function addBindingNames(scope: Set<string>, node: unknown): void {
  const names = isNunjucksAstNode(node) && node.typename === 'Array' ? childrenOf(node) : node;
  for (const binding of Array.isArray(names) ? names : [names]) {
    const name = getSymbolName(binding);
    if (name) {
      scope.add(name);
    }
  }
}

function lookupSegment(node: unknown): string | undefined {
  const name = getSymbolName(node);
  if (name) {
    return `[${name}]`;
  }
  if (!isNunjucksAstNode(node) || node.typename !== 'Literal') {
    return undefined;
  }
  const { value } = node;
  return typeof value === 'string' && /^[\p{ID_Start}_]\p{ID_Continue}*$/u.test(value)
    ? `.${value}`
    : `[${JSON.stringify(value)}]`;
}

const rendererGlobals = new Set(['env', 'range', 'cycler', 'joiner']);
type RenderInputs = { vars: Record<string, unknown>; assigned?: Set<string> };
type ReferenceMode = 'inputs' | 'references' | RenderInputs;
type VariableReference = { root: string; path: string; plainIterable?: boolean };

// Consume each lookup chain once. Dynamic indexes remain separate expressions,
// even when the object being indexed is local to a loop.
function lookupReference(node: NunjucksAstNode, pending: unknown[]): VariableReference | undefined {
  const segments: (string | undefined)[] = [];
  let target: unknown = node;
  while (isNunjucksAstNode(target) && target.typename === 'LookupVal') {
    segments.push(lookupSegment(target.val));
    pending.push(target.val);
    target = target.target;
  }
  const root = getSymbolName(target);
  if (root) {
    const path = segments.includes(undefined) ? root : root + segments.reverse().join('');
    return { root, path };
  }
  if (target !== node) {
    pending.push(target);
  }
  return undefined;
}

function isDefaultFilter(node: NunjucksAstNode): boolean {
  const name = getSymbolName(node.name);
  return node.typename === 'Filter' && (name === 'default' || name === 'd');
}

function isExistenceTest(node: NunjucksAstNode): boolean {
  const name = getSymbolName(node.typename === 'FunCall' ? node.name : node);
  return name === 'defined' || name === 'undefined';
}

// A later set can change an input before the next iteration. Collect targets
// independently of lexical bindings, including assignments in conditional bodies.
function collectSetTargets(root: NunjucksAstNode): Set<string> {
  const assigned = new Set<string>();
  const pending: unknown[] = [root];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) {
        pending.push(child);
      }
    } else if (isNunjucksAstNode(node)) {
      if (node.typename === 'Set') {
        addBindingNames(assigned, node.targets);
        pending.push(node.body); // Capture bodies are absent from Set.fields.
      }
      for (const field of node.fields ?? []) {
        pending.push(node[field]);
      }
    }
  }
  return assigned;
}

// Only read literals and direct input data. Never invoke a getter or mistake
// a top-level value for a loop local with the same name.
function knownInput(node: unknown, { vars, assigned }: RenderInputs, scope: Set<string>): unknown {
  const input = unwrapGroup(node);
  if (input?.typename === 'Literal') {
    return input.value;
  }
  const name = getSymbolName(input);
  return name && !scope.has(name) && !assigned?.has(name)
    ? Object.getOwnPropertyDescriptor(vars, name)?.value
    : undefined;
}

// Default fallbacks and existence tests accept missing names and lookups.
// Expressions inside them, such as the filter in defaults[locale | trim], still run.
function optionalRenderDependencies(
  pending: unknown[],
  inputs: RenderInputs,
  scope: Set<string>,
): NunjucksAstNode[] {
  // Follow wrapper filters through to a guarded operand. A default without
  // a known fallback can still pass undefined to a filter like trim.
  function canUnwrap(child: NunjucksAstNode) {
    const filter = unwrapGroup(child);
    if (filter?.typename !== 'Filter') {
      return false;
    }
    return (
      !isDefaultFilter(filter) || knownInput(childrenOf(filter.args)[1], inputs, scope) != null
    );
  }

  const required: NunjucksAstNode[] = [];
  while (pending.length) {
    const arg = pending.pop();
    if (!isNunjucksAstNode(arg) || arg.typename === 'Symbol' || arg.typename === 'Literal') {
      continue;
    }
    if (arg.typename === 'LookupVal') {
      pending.push(arg.target, arg.val);
    } else if (arg.typename === 'Group' || arg.typename === 'Filter') {
      const eager = arg.typename === 'Filter' && !isDefaultFilter(arg);
      for (const child of childrenOf(arg.args ?? arg)) {
        if (eager && !canUnwrap(child)) {
          required.push(child);
        } else {
          pending.push(child);
        }
      }
    } else {
      required.push(arg);
    }
  }
  return required;
}

function unwrapGroup(node: unknown): NunjucksAstNode | undefined {
  while (isNunjucksAstNode(node) && node.typename === 'Group') {
    const children = childrenOf(node);
    if (children.length !== 1) {
      break;
    }
    node = children[0];
  }
  return isNunjucksAstNode(node) ? node : undefined;
}

// Only literals can decide reachability here. A name may be a loop local,
// and dependency discovery must never evaluate a user function or filter.
function literalTruth(node: NunjucksAstNode | undefined): boolean | undefined {
  let negated = false;
  while (node?.typename === 'Not') {
    negated = !negated;
    node = unwrapGroup(node.target);
  }
  return node?.typename === 'Literal' ? Boolean(node.value) !== negated : undefined;
}

// Visit a chain of the same operator left to right, regardless of parentheses.
// In a or true or b, keep a as a dependency but stop before b.
function renderCondition(node: unknown) {
  const root = unwrapGroup(node);
  const operator = root?.typename;
  const operands = [root];
  const dependencies: unknown[] = [];
  let truth: boolean | undefined;
  while (operands.length) {
    const operand = operands.pop();
    if ((operator === 'And' || operator === 'Or') && operand?.typename === operator) {
      operands.push(unwrapGroup(operand.right), unwrapGroup(operand.left));
      continue;
    }
    truth = literalTruth(operand);
    if (truth === undefined) {
      dependencies.push(operand);
    } else if ((operator === 'Or' && truth) || (operator === 'And' && !truth)) {
      return { dependencies, truth };
    }
  }
  return { dependencies, truth: dependencies.length ? undefined : truth };
}

function renderBranches(node: NunjucksAstNode, inputs: RenderInputs, scope: Set<string>) {
  const { dependencies, truth } = renderCondition(node.cond);
  const selected =
    truth ?? (node.typename === 'If' ? knownInput(node.cond, inputs, scope) : undefined);
  if (typeof selected !== 'boolean') {
    return [...dependencies, node.body, node.else_];
  }
  // An if body shares its enclosing scope. Only carry assignments out of a known branch.
  const branch = selected ? node.body : node.else_;
  const body =
    isNunjucksAstNode(branch) && branch.typename === 'NodeList' ? branch.children : branch;
  return [...dependencies, body];
}

function expressionChildren(
  node: NunjucksAstNode,
  mode: ReferenceMode,
  scope: Set<string>,
): unknown[] {
  if (typeof mode === 'object') {
    if (node.typename === 'And' || node.typename === 'Or') {
      return renderCondition(node).dependencies;
    }
    if (node.typename === 'If' || node.typename === 'InlineIf') {
      return renderBranches(node, mode, scope);
    }
  }

  switch (node.typename) {
    case 'Block':
      return [node.body];
    case 'Pair':
      return [node.value];
    case 'Filter': {
      const args = childrenOf(node.args);
      // Redteam injects into the operand, never a filter argument like truncate(limit).
      if (mode === 'inputs') {
        return [args[0]];
      }
      return typeof mode === 'object' && isDefaultFilter(node)
        ? [args[0], optionalRenderDependencies(args.slice(1), mode, scope)]
        : args;
    }
    case 'FunCall': {
      const name = getSymbolName(node.name);
      // A bare input can shadow a global. Only a call like range(limit) uses it here.
      if (mode === 'inputs' && name && rendererGlobals.has(name)) {
        return [];
      }
      return [node.name, childrenOf(node.args)];
    }
    case 'Is': {
      const right = node.right;
      if (typeof mode === 'object' && isNunjucksAstNode(right) && isExistenceTest(right)) {
        return [optionalRenderDependencies([node.left], mode, scope), childrenOf(right.args)];
      }
      if (!isNunjucksAstNode(right) || right.typename === 'Symbol') {
        return [node.left];
      }
      return [node.left, right.typename === 'FunCall' ? childrenOf(right.args) : right];
    }
    default:
      return (node.fields ?? []).map((field) => node[field]);
  }
}

/**
 * Walk a Nunjucks macro/caller signature left-to-right. Positional args and
 * earlier keyword defaults are visible to later defaults, but the current
 * keyword is not bound until its own default value has been evaluated.
 */
function* analyzeSignatureArgs(
  argsNode: unknown,
  mode: ReferenceMode,
  scope: Set<string>,
): Generator<VariableReference> {
  for (const param of childrenOf(argsNode)) {
    if (param.typename === 'KeywordArgs') {
      for (const pair of childrenOf(param)) {
        yield* freeVariables(pair.value, mode, scope);
        addBindingNames(scope, pair.key);
      }
    } else if (getSymbolName(param)) {
      addBindingNames(scope, param);
    } else {
      yield* freeVariables(param, mode, scope);
    }
  }
}

/**
 * Share lexical scope rules between reference checks and loop input discovery.
 * Recurse only for scoped statements. Nunjucks builds arbitrarily deep expressions
 * from flat input like make().x().x(), so keep all expression children on one stack.
 */
function* freeVariables(
  root: unknown,
  mode: ReferenceMode,
  scope = new Set<string>(),
): Generator<VariableReference> {
  const visit = (node: unknown, local = scope) => freeVariables(node, mode, local);
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        pending.push(node[i]);
      }
      continue;
    }
    if (!isNunjucksAstNode(node)) {
      continue;
    }

    switch (node.typename) {
      case 'Symbol':
      case 'LookupVal': {
        const variable = lookupReference(node, pending);
        if (variable && !scope.has(variable.root)) {
          yield variable;
        }
        break;
      }
      case 'For':
      case 'AsyncEach':
      case 'AsyncAll': {
        const iterable = getSymbolName(node.arr);
        if (!iterable) {
          yield* visit(node.arr);
        } else if (!scope.has(iterable)) {
          yield { root: iterable, path: iterable, plainIterable: true };
        }
        const bodyScope = new Set(scope);
        bodyScope.add('loop');
        addBindingNames(bodyScope, node.name);
        yield* visit(childrenOf(node.body), bodyScope);
        yield* visit(node.else_);
        break;
      }
      case 'Macro':
      case 'Caller': {
        const local = new Set(scope);
        yield* analyzeSignatureArgs(node.args, mode, local);
        if (node.typename === 'Macro') {
          addBindingNames(local, node.name);
          addBindingNames(scope, node.name);
        }
        yield* visit(childrenOf(node.body), local);
        break;
      }
      case 'Import':
        yield* visit(node.template);
        addBindingNames(scope, node.target);
        break;
      case 'FromImport':
        yield* visit(node.template);
        addBindingNames(
          scope,
          childrenOf(node.names).map((name) => (name.typename === 'Pair' ? name.value : name)),
        );
        break;
      case 'Set':
        yield* visit(node.value);
        yield* visit(node.body);
        addBindingNames(scope, node.targets);
        break;
      case 'NodeList':
        // A declaration is visible to later siblings, but not outside this block.
        yield* visit(node.children, new Set(scope));
        break;
      default: {
        const children = expressionChildren(node, mode, scope);
        for (let i = children.length - 1; i >= 0; i--) {
          pending.push(children[i]);
        }
      }
    }
  }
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

const commentRegex = /\{#[\s\S]*?#\}/g;

// Only loops need scoped binding analysis. Preserve ordinary placeholder and
// filter extraction, including the original fallback on malformed input.
function hasForLoop(template: string): boolean {
  return template.includes('{%') && /\{%-?\s*for\s/.test(template.replace(commentRegex, ''));
}

function loopReferences(template: string, mode: ReferenceMode) {
  if (hasForLoop(template)) {
    const parsed = parseNunjucksTemplate(template);
    if (parsed.ok) {
      if (typeof mode === 'object' && template.includes('set')) {
        return freeVariables(parsed.ast, { ...mode, assigned: collectSetTargets(parsed.ast) });
      }
      return freeVariables(parsed.ast, mode);
    }
  }
}

export function referencesUndefinedVariables(
  template: string,
  vars: Record<string, unknown>,
): boolean {
  const references = loopReferences(template, { vars });
  if (references) {
    // The AST already knows the exact root, including Unicode names. _conversation
    // is supplied only for some evaluations, so retain it as a dependency here.
    for (const { root } of references) {
      if (!rendererGlobals.has(root) && vars[root] === undefined) {
        return true;
      }
    }
    return false;
  }

  return extractVariablesWithRegex(template).some((variableName) => {
    const rootVariableName = /^[\p{ID_Start}_]\p{ID_Continue}*/u.exec(variableName)?.[0];
    return Boolean(
      rootVariableName && rootVariableName !== 'env' && vars[rootVariableName] === undefined,
    );
  });
}

/** Extract user-supplied paths from a Nunjucks template. */
export function extractVariablesFromTemplate(template: string): string[] {
  const references = loopReferences(template, 'inputs');
  if (!references) {
    return extractVariablesWithRegex(template);
  }

  // Bare iterables historically come last. Redteam uses that order for injectVar.
  const variables = new Set<string>();
  const iterables = new Set<string>();
  for (const { root, path, plainIterable } of references) {
    if (root !== '_conversation' && (root !== 'env' || path === root)) {
      (plainIterable ? iterables : variables).add(path);
    }
  }
  for (const iterable of iterables) {
    variables.add(iterable);
  }
  return Array.from(variables);
}

function extractVariablesWithRegex(template: string): string[] {
  const variableSet = new Set<string>();
  const regex =
    /\{\{[\s]*([^{}\s|]+)[\s]*(?:\|[^}]+)?\}\}|\{%[\s]*(?:if|for)[\s]+([^{}\s]+)[\s]*.*?%\}/g;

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
 * Loop analysis also finds auxiliary dependencies such as the index in data[index].
 * Prefer the original direct inputs when available. Generation and replay must
 * agree on which value to keep literal, even for exports without an injectVar.
 */
export function extractInjectionVariables(templates: string[]): string[] {
  const variables = extractVariablesFromTemplates(templates);
  if (variables.length < 2 || !templates.some(hasForLoop)) {
    return variables;
  }
  // Preserve direct input order even if a name first appears as an index.
  const free = new Set(variables);
  const direct = new Set(templates.flatMap(extractVariablesWithRegex));
  const inputs = Array.from(direct).filter(
    (name) => free.has(name) && !name.includes('.') && !name.includes('['),
  );
  return inputs.length ? inputs : variables;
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
  for (const { root } of freeVariables(parseResult.ast, 'references')) {
    if (root === variableName) {
      return { referenced: true, parsed: true };
    }
  }
  return { referenced: false, parsed: true };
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
