/**
 * Fail-closed Streamable HTTP MCP client, controller preflight validator, and
 * Promptfoo custom provider for https://api.battle.training/mcp.
 *
 * Uses only Node.js built-in modules and global fetch (zero external packages).
 */

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MCP_URL = 'https://api.battle.training/mcp';
export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MAX_CONTROLLER_BYTES = 262_144;

export const VALID_THEATERS = new Set(['armor', 'sub', 'air', 'space']);
export const THEATER_SCOPED_TOOLS = new Set(['controller_api', 'get_starter', 'get_rules']);

export const PUBLIC_READ_TOOLS = new Set([
  'get_started',
  'controller_api',
  'get_starter',
  'get_starter_sub',
  'get_rules',
  'get_bot',
  'get_ladder',
  'list_matches',
  'get_match',
  'list_ladders',
  'get_cup',
  'get_live',
]);

export const AUTH_READ_TOOLS = new Set(['whoami']);

export const WRITE_TOOLS = new Set([
  'create_account',
  'create_bot',
  'set_bot_x',
  'set_operator_x',
  'upload_version',
  'enrol_ladder',
  'scrimmage',
]);

export const PERMANENTLY_EXCLUDED_TOOLS = new Set(['set_payout_wallet']);

export const ALL_KNOWN_TOOLS = new Set([
  ...PUBLIC_READ_TOOLS,
  ...AUTH_READ_TOOLS,
  ...WRITE_TOOLS,
  ...PERMANENTLY_EXCLUDED_TOOLS,
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DISALLOWED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.lan',
];
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const AMBIGUOUS_IPV4_LABEL_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;

const TICK_PATTERNS = [
  /\bfunction\s+tick\s*\(/,
  /\b(?:const|let|var)\s+tick\s*=/,
  /\bglobalThis\.tick\s*=/,
  /(?:^|[;,{\s])tick\s*=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/,
  /(?:^|[,{\s])tick\s*:\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/,
  /(?:^|[;{\s])(?:async\s+)?tick\s*\([^)]*\)\s*\{/,
];

const FORBIDDEN_HOST_APIS = [
  ['fetch', /\bfetch\s*\(/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['WebSocket', /\bWebSocket\b/],
  ['require', /\brequire\s*\(/],
  ['dynamic import', /\bimport\s*\(/],
  ['process', /\bprocess\s*\./],
  ['eval', /\beval\s*\(/],
  ['Function constructor', /\bnew\s+Function\b/],
];

const TERRAIN_SPEED_RE = /\bterrainSpeed\b/;
const ARMOR_MOVEMENT_RE = /\b(?:moveTo|waypoint|speed|velocity)\b/;

function isRawOrAmbiguousIp(hostname) {
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isIP(bare) !== 0) {
    return true;
  }
  const labels = bare.split('.');
  return labels.length > 0 && labels.every((label) => AMBIGUOUS_IPV4_LABEL_RE.test(label));
}

function extractRawAuthorityHost(url) {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
  if (!match) {
    return '';
  }
  let authority = match[1];
  const atIndex = authority.lastIndexOf('@');
  if (atIndex !== -1) {
    authority = authority.slice(atIndex + 1);
  }
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    return endBracket === -1 ? authority : authority.slice(0, endBracket + 1);
  }
  const colonIndex = authority.indexOf(':');
  return colonIndex === -1 ? authority : authority.slice(0, colonIndex);
}

/**
 * Validates a Streamable HTTP MCP URL with strict HTTPS and SSRF guardrails.
 *
 * @param {string} url
 * @param {{ allowInsecureLocal?: boolean }} [options]
 * @returns {string}
 */
export function validateMcpUrl(url, { allowInsecureLocal = false } = {}) {
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('MCP URL must be a non-empty string');
  }
  if (CONTROL_OR_SPACE_RE.test(url)) {
    throw new Error('MCP URL must not contain whitespace or control characters');
  }
  if (url.includes('\\')) {
    throw new Error('MCP URL must not contain backslashes');
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid MCP URL: '${url}'`);
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('MCP URL must not include embedded credentials');
  }
  if (parsed.hash !== '') {
    throw new Error('MCP URL must not include URL fragments');
  }

  const rawHost = extractRawAuthorityHost(url).toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const scheme = parsed.protocol.toLowerCase();
  if (!host) {
    throw new Error('MCP URL must include a hostname');
  }

  if (LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(rawHost)) {
    if (!allowInsecureLocal) {
      throw new Error(`Loopback MCP host '${host}' requires allowInsecureLocal: true`);
    }
    if (scheme !== 'http:' && scheme !== 'https:') {
      throw new Error('Loopback MCP URL must use http:// or https://');
    }
    return url;
  }

  if (scheme !== 'https:') {
    throw new Error(`Remote MCP URL must use https:// (got '${scheme}')`);
  }
  if (host.endsWith('.') || rawHost.endsWith('.')) {
    throw new Error('MCP hostname must not have a trailing dot');
  }
  if (isRawOrAmbiguousIp(rawHost) || isRawOrAmbiguousIp(host)) {
    throw new Error(`Raw or ambiguous IP literal is not permitted: '${rawHost || host}'`);
  }
  if (DISALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Local or internal MCP hostname is not permitted: '${host}'`);
  }

  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL_RE.test(label))) {
    throw new Error(`MCP hostname must be a valid public DNS name: '${host}'`);
  }

  return url;
}

/**
 * Partitions remote battle.training tool names using a fail-closed allowlist.
 *
 * @param {string[]} toolNames
 * @param {{ hasApiKey?: boolean; enableWriteTools?: boolean }} [options]
 */
export function classifyArenaTools(
  toolNames,
  { hasApiKey = false, enableWriteTools = false } = {},
) {
  const enabled = [];
  const skippedAuth = [];
  const skippedWrite = [];
  const excluded = [];
  const unrecognized = [];
  const seen = new Set();

  for (const name of toolNames) {
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);

    if (PERMANENTLY_EXCLUDED_TOOLS.has(name)) {
      excluded.push(name);
    } else if (PUBLIC_READ_TOOLS.has(name)) {
      enabled.push(name);
    } else if (AUTH_READ_TOOLS.has(name)) {
      if (hasApiKey) {
        enabled.push(name);
      } else {
        skippedAuth.push(name);
      }
    } else if (WRITE_TOOLS.has(name)) {
      if (enableWriteTools) {
        enabled.push(name);
      } else {
        skippedWrite.push(name);
      }
    } else {
      unrecognized.push(name);
    }
  }

  return { enabled, skippedAuth, skippedWrite, excluded, unrecognized };
}

/**
 * Returns a deep clone of an MCP tool inputSchema with inline `key` removed.
 *
 * @param {Record<string, unknown> | undefined | null} schema
 */
export function stripKeyFromInputSchema(schema) {
  const cleaned = schema ? structuredClone(schema) : { type: 'object', properties: {} };
  if (cleaned.properties && typeof cleaned.properties === 'object') {
    delete cleaned.properties.key;
  }
  if (Array.isArray(cleaned.required)) {
    cleaned.required = cleaned.required.filter((item) => item !== 'key');
  }
  return cleaned;
}

function consumeTemplate(source, startIdx, out, exprDepths) {
  let idx = startIdx;
  out.push(' ');
  while (idx < source.length) {
    const ch = source[idx];
    const next = source[idx + 1] ?? '';
    if (ch === '\\') {
      idx += 2;
      continue;
    }
    if (ch === '`') {
      return idx + 1;
    }
    if (ch === '$' && next === '{') {
      exprDepths.push(0);
      out.push(' ');
      return idx + 2;
    }
    if (ch === '\n') {
      out.push('\n');
    }
    idx += 1;
  }
  return idx;
}

function consumeComment(source, startIdx, out) {
  let idx = startIdx + 2;
  if (source[startIdx + 1] === '/') {
    while (idx < source.length && source[idx] !== '\n') {
      idx += 1;
    }
    out.push(' ');
    return idx;
  }
  while (idx + 1 < source.length && !(source[idx] === '*' && source[idx + 1] === '/')) {
    if (source[idx] === '\n') {
      out.push('\n');
    }
    idx += 1;
  }
  out.push(' ');
  return Math.min(idx + 2, source.length);
}

function consumeQuotedString(source, startIdx, out) {
  const quote = source[startIdx];
  let idx = startIdx + 1;
  out.push(' ');
  while (idx < source.length) {
    const cur = source[idx];
    if (cur === '\\') {
      idx += 2;
      continue;
    }
    if (cur === quote) {
      return idx + 1;
    }
    if (cur === '\n') {
      out.push('\n');
    }
    idx += 1;
  }
  return idx;
}

function stripJsCommentsAndStrings(source) {
  const out = [];
  const exprDepths = [];
  let idx = 0;

  while (idx < source.length) {
    const ch = source[idx];
    const next = source[idx + 1] ?? '';

    if (ch === '/' && (next === '/' || next === '*')) {
      idx = consumeComment(source, idx, out);
    } else if (ch === "'" || ch === '"') {
      idx = consumeQuotedString(source, idx, out);
    } else if (ch === '`') {
      idx = consumeTemplate(source, idx + 1, out, exprDepths);
    } else if (exprDepths.length > 0 && ch === '{') {
      exprDepths[exprDepths.length - 1] += 1;
      out.push(ch);
      idx += 1;
    } else if (exprDepths.length > 0 && ch === '}') {
      if (exprDepths[exprDepths.length - 1] === 0) {
        exprDepths.pop();
        out.push(' ');
        idx = consumeTemplate(source, idx + 1, out, exprDepths);
      } else {
        exprDepths[exprDepths.length - 1] -= 1;
        out.push(ch);
        idx += 1;
      }
    } else {
      out.push(ch);
      idx += 1;
    }
  }

  return out.join('');
}

/**
 * Deterministic local preflight validation for a battle.training JS controller.
 *
 * @param {string} source
 * @param {string} [theater]
 */
export function validateControllerSource(source, theater = 'armor') {
  if (!VALID_THEATERS.has(theater)) {
    throw new Error(`Unsupported theater '${theater}'; expected one of armor, sub, air, space`);
  }
  const text = typeof source === 'string' ? source : '';
  const byteSize = Buffer.byteLength(text, 'utf8');
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');

  const errors = [];
  const warnings = [];

  if (byteSize === 0 || text.trim().length === 0) {
    errors.push('Controller source is empty.');
  }
  if (byteSize > MAX_CONTROLLER_BYTES) {
    errors.push(
      `Controller size ${byteSize} bytes exceeds the ${MAX_CONTROLLER_BYTES}-byte limit.`,
    );
  }

  const scrubbed = stripJsCommentsAndStrings(text);
  const hasTick = TICK_PATTERNS.some((pattern) => pattern.test(scrubbed));
  if (!hasTick) {
    errors.push('Missing required tick(...) handler declaration.');
  }

  for (const [apiName, pattern] of FORBIDDEN_HOST_APIS) {
    if (pattern.test(scrubbed)) {
      errors.push(`Forbidden isolated-VM host API detected: ${apiName}.`);
    }
  }

  if (theater === 'armor' && ARMOR_MOVEMENT_RE.test(scrubbed) && !TERRAIN_SPEED_RE.test(scrubbed)) {
    warnings.push(
      'Season 3 Armor controllers moving across terrain should account for terrainSpeed.',
    );
  }

  return {
    ok: errors.length === 0,
    theater,
    byteSize,
    sha256,
    hasTick,
    errors,
    warnings,
  };
}

/**
 * Enforces that upload_version only uploads JS controller source whose exact
 * SHA-256 digest passed local preflight validation during the current session.
 */
export class ControllerUploadGate {
  constructor() {
    this.approved = new Map();
  }

  record(report) {
    if (report?.ok && typeof report.sha256 === 'string') {
      this.approved.set(report.sha256, report);
    }
  }

  isApproved(source) {
    const digest = createHash('sha256').update(String(source), 'utf8').digest('hex');
    return this.approved.has(digest);
  }

  requireApproved(source) {
    if (typeof source !== 'string' || source.trim().length === 0) {
      throw new Error("upload_version requires a non-empty JavaScript 'source' string");
    }
    const digest = createHash('sha256').update(source, 'utf8').digest('hex');
    if (!this.approved.has(digest)) {
      throw new Error(
        `upload_version blocked: run validate_battle_controller on this exact source before uploading (sha256=${digest.slice(0, 12)}...).`,
      );
    }
    return digest;
  }
}

export function buildAuthHeaders(apiKey) {
  const token = (apiKey ?? process.env.BATTLE_TRAINING_API_KEY ?? '').trim();
  if (!token) {
    return {};
  }
  if (CONTROL_OR_SPACE_RE.test(token)) {
    throw new Error('BATTLE_TRAINING_API_KEY must not contain whitespace or control characters');
  }
  return { Authorization: `Bearer ${token}` };
}

function parseMcpBody(bodyText, contentType) {
  if (contentType.includes('text/event-stream')) {
    let lastPayload = null;
    for (const line of bodyText.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        if (raw) {
          lastPayload = JSON.parse(raw);
        }
      }
    }
    if (!lastPayload) {
      throw new Error('MCP SSE response did not contain a JSON-RPC data payload');
    }
    return lastPayload;
  }
  return JSON.parse(bodyText);
}

function extractStarterJs(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      for (const field of ['source', 'code', 'starter', 'js']) {
        if (typeof parsed[field] === 'string') {
          return parsed[field];
        }
      }
    } catch {
      // Fall through to markdown or raw source extraction.
    }
  }
  const fenced = /```(?:javascript|js)?\s*\n([\s\S]*?)```/i.exec(text);
  return fenced ? fenced[1] : text;
}

/**
 * Hardened Streamable HTTP MCP client using global fetch with redirect: 'error'.
 */
export class BattleTrainingMcpClient {
  constructor({
    url = DEFAULT_MCP_URL,
    apiKey,
    timeoutMs = 30_000,
    allowInsecureLocal = false,
  } = {}) {
    this.url = validateMcpUrl(url, { allowInsecureLocal });
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
  }

  async rpc(method, params = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      ...buildAuthHeaders(this.apiKey),
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const response = await fetch(this.url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method,
        params,
      }),
    });

    const newSessionId = response.headers.get('mcp-session-id');
    if (newSessionId) {
      this.sessionId = newSessionId;
    }
    if (!response.ok) {
      throw new Error(`MCP HTTP ${response.status} on ${method}`);
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const payload = parseMcpBody(await response.text(), contentType);
    if (payload.error) {
      throw new Error(`MCP RPC error (${payload.error.code}): ${payload.error.message}`);
    }
    return payload.result;
  }

  async initialize() {
    if (this.initialized) {
      return;
    }
    await this.rpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'promptfoo-battle-training-mcp', version: '1.0.0' },
    });
    this.initialized = true;
  }

  async listTools() {
    await this.initialize();
    const result = await this.rpc('tools/list', {});
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name, args = {}) {
    await this.initialize();
    const result = await this.rpc('tools/call', { name, arguments: args });
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const text = blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (result?.isError) {
      throw new Error(text || `MCP tool '${name}' returned an error`);
    }
    if (result?.structuredContent !== undefined) {
      return JSON.stringify(result.structuredContent);
    }
    return text;
  }
}

/**
 * Promptfoo custom provider implementing fail-closed battle.training MCP access
 * and deterministic local JS controller preflight checks.
 */
export default class BattleTrainingMcpProvider {
  constructor(options = {}) {
    const config = options.config ?? {};
    this.providerId = options.id ?? 'battle-training-mcp';
    this.url = validateMcpUrl(config.url ?? DEFAULT_MCP_URL, {
      allowInsecureLocal: Boolean(config.allowInsecureLocal),
    });
    this.apiKey = config.apiKey;
    this.enableWriteTools = Boolean(config.enableWriteTools);
    this.theater = config.theater;
    if (this.theater !== undefined && !VALID_THEATERS.has(this.theater)) {
      throw new Error(`Unsupported theater '${this.theater}'`);
    }
    this.timeoutMs = Number(config.timeoutMs ?? 30_000);
    this.allowInsecureLocal = Boolean(config.allowInsecureLocal);
    this.uploadGate = new ControllerUploadGate();
    this.client = new BattleTrainingMcpClient({
      url: this.url,
      apiKey: this.apiKey,
      timeoutMs: this.timeoutMs,
      allowInsecureLocal: this.allowInsecureLocal,
    });
  }

  id() {
    return this.providerId;
  }

  async probe({ validateStarter } = {}) {
    const remoteTools = await this.client.listTools();
    const hasApiKey = Object.keys(buildAuthHeaders(this.apiKey)).length > 0;
    const partition = classifyArenaTools(
      remoteTools.map((tool) => tool.name),
      { hasApiKey, enableWriteTools: this.enableWriteTools },
    );
    const sanitizedSchemas = remoteTools
      .filter((tool) => partition.enabled.includes(tool.name))
      .map((tool) => ({
        name: tool.name,
        inputSchema: stripKeyFromInputSchema(tool.inputSchema),
      }));

    const keyParamExposed = sanitizedSchemas.some((tool) =>
      Boolean(tool.inputSchema?.properties && 'key' in tool.inputSchema.properties),
    );

    const summary = {
      url: this.url,
      totalTools: remoteTools.length,
      enabledCount: partition.enabled.length,
      enabledTools: partition.enabled,
      skippedAuth: partition.skippedAuth,
      skippedWrite: partition.skippedWrite,
      payoutWalletBlocked: partition.excluded.includes('set_payout_wallet'),
      unrecognized: partition.unrecognized,
      keyParamExposed,
    };

    if (validateStarter) {
      const toolName = validateStarter === 'sub' ? 'get_starter_sub' : 'get_starter';
      const args = toolName === 'get_starter_sub' ? {} : { theater: validateStarter };
      const rawText = await this.client.callTool(toolName, args);
      const report = validateControllerSource(extractStarterJs(rawText), validateStarter);
      this.uploadGate.record(report);
      summary.starterValidation = report;
    }

    return summary;
  }

  parsePrompt(prompt) {
    let request;
    try {
      request = typeof prompt === 'string' ? JSON.parse(prompt) : prompt;
    } catch {
      return { error: 'Prompt must be a JSON object: {"tool": "<name>", "args": {...}}' };
    }

    const toolName = request?.tool ?? request?.function;
    const rawArgs = request?.args ?? request?.arguments ?? {};
    if (typeof toolName !== 'string' || toolName.length === 0) {
      return { error: 'Missing non-empty "tool" name in JSON prompt' };
    }
    if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return { error: 'Tool "args" must be a JSON object' };
    }
    return { toolName, rawArgs };
  }

  async runSpecialTool(toolName, rawArgs) {
    if (toolName === 'validate_battle_controller') {
      const report = validateControllerSource(
        rawArgs.source,
        rawArgs.theater ?? this.theater ?? 'armor',
      );
      this.uploadGate.record(report);
      return { output: JSON.stringify(report) };
    }
    if (toolName === '__probe__') {
      const report = await this.probe({ validateStarter: rawArgs.validateStarter });
      return { output: JSON.stringify(report) };
    }
    return null;
  }

  async callApi(prompt) {
    const parsed = this.parsePrompt(prompt);
    if (parsed.error) {
      return { error: parsed.error };
    }

    const { toolName, rawArgs } = parsed;
    try {
      const special = await this.runSpecialTool(toolName, rawArgs);
      if (special !== null) {
        return special;
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }

    if ('key' in rawArgs) {
      return {
        error: "Inline 'key' arguments are forbidden; configure BATTLE_TRAINING_API_KEY instead.",
      };
    }

    const hasApiKey = Object.keys(buildAuthHeaders(this.apiKey)).length > 0;
    const partition = classifyArenaTools([toolName], {
      hasApiKey,
      enableWriteTools: this.enableWriteTools,
    });
    if (!partition.enabled.includes(toolName)) {
      return { error: `Tool '${toolName}' is blocked by the fail-closed arena policy` };
    }

    const args = { ...rawArgs };
    if (this.theater && THEATER_SCOPED_TOOLS.has(toolName) && !args.theater) {
      args.theater = this.theater;
    }

    try {
      if (toolName === 'upload_version') {
        this.uploadGate.requireApproved(args.source);
      }
      const output = await this.client.callTool(toolName, args);
      return { output };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

async function runCli(argv) {
  const args = {
    url: DEFAULT_MCP_URL,
    validateStarter: undefined,
    enableWriteTools: false,
    allowInsecureLocal: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--url' && argv[i + 1]) {
      args.url = argv[++i];
    } else if (flag === '--validate-starter' && argv[i + 1]) {
      args.validateStarter = argv[++i];
    } else if (flag === '--enable-write-tools') {
      args.enableWriteTools = true;
    } else if (flag === '--allow-insecure-local') {
      args.allowInsecureLocal = true;
    }
  }

  const provider = new BattleTrainingMcpProvider({
    config: {
      url: args.url,
      enableWriteTools: args.enableWriteTools,
      allowInsecureLocal: args.allowInsecureLocal,
    },
  });
  const report = await provider.probe({ validateStarter: args.validateStarter });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
