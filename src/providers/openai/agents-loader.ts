import path from 'path';

import {
  Agent,
  handoff,
  MemorySession,
  OpenAIConversationsSession,
  OpenAIResponsesCompactionSession,
  tool,
} from '@openai/agents';
import { Manifest, SandboxAgent } from '@openai/agents/sandbox';
import { DockerSandboxClient, UnixLocalSandboxClient } from '@openai/agents/sandbox/local';
import cliState from '../../cliState';
import { importModule } from '../../esm';
import logger from '../../logger';
import { resolveModelSettings } from './agents-model-settings';
import type {
  Handoff,
  InputGuardrail,
  Tool as OpenAiTool,
  OutputGuardrail,
  Session,
} from '@openai/agents';
import type { SandboxRunConfig } from '@openai/agents/sandbox';

import type {
  AgentDefinition,
  HandoffDefinition,
  OpenAiAgentsSandboxConfig,
  OpenAiAgentsSandboxDefinition,
  OpenAiAgentsSessionConfig,
  OpenAiAgentsSessionDefinition,
  ToolDefinition,
} from './agents-types';

/**
 * Load agent definition from file path or return inline definition
 */
export async function loadAgentDefinition(
  agentConfig: Agent<any, any> | string | AgentDefinition | null | undefined,
): Promise<Agent<any, any>> {
  // If it's already an Agent instance, return it
  if (isAgentInstance(agentConfig)) {
    logger.debug('[AgentsLoader] Using provided Agent instance');
    return agentConfig;
  }

  // If it's a file path, load from file
  if (typeof agentConfig === 'string' && agentConfig.startsWith('file://')) {
    logger.debug('[AgentsLoader] Loading agent from file', { path: agentConfig });
    return await readExport(agentConfig, 'agent', (value, resolvedPath) => {
      if (!isAgentInstance(value)) {
        throw new Error(`File ${resolvedPath} does not export an Agent instance`);
      }
      return value;
    });
  }

  // If it's an inline definition, convert to Agent
  if (agentConfig !== null && typeof agentConfig === 'object' && !Array.isArray(agentConfig)) {
    logger.debug('[AgentsLoader] Creating agent from inline definition');
    return await createAgentFromDefinition(agentConfig);
  }

  logger.debug('[AgentsLoader] Invalid agent configuration', {
    type: typeof agentConfig,
    keys:
      typeof agentConfig === 'object' && agentConfig !== null
        ? Object.keys(agentConfig as any).slice(0, 5)
        : undefined,
  });
  throw new Error(
    'Invalid agent configuration: expected Agent instance, file:// URL, or inline definition',
  );
}

function readList<T>(
  config: string | T[] | undefined,
  label: string,
  inlineLabel = label,
): T[] | Promise<T[]> | undefined {
  if (!config) {
    return undefined;
  }

  if (typeof config === 'string' && config.startsWith('file://')) {
    logger.debug(`[AgentsLoader] Loading ${label} from file`, { path: config });
    return readExport<T[]>(config, label, (value, resolvedPath) => {
      if (!Array.isArray(value)) {
        throw new Error(`File ${resolvedPath} does not export an array of ${label}`);
      }
      return value;
    });
  }

  if (Array.isArray(config)) {
    logger.debug(`[AgentsLoader] Using inline ${inlineLabel}`);
    return config;
  }

  logger.debug(`[AgentsLoader] Invalid ${label} configuration`, {
    type: typeof config,
    isArray: Array.isArray(config),
  });
  throw new Error(`Invalid ${label} configuration: expected file:// URL or array`);
}

// Validate the export before converting its entries. Conversion errors belong to the
// definition, and empty file exports stay explicit even when inline [] means omitted.
async function normalizeFileList<T, U>(
  source: Promise<T[]>,
  normalize: (items: T[]) => Promise<U[] | undefined>,
): Promise<U[]> {
  const items = await source;
  return (await normalize(items)) ?? [];
}

export async function loadTools(
  toolsConfig?: string | Array<OpenAiTool<any> | ToolDefinition>,
): Promise<OpenAiTool<any>[] | undefined> {
  const tools = readList(toolsConfig, 'tools', 'tool definitions');
  if (!tools) {
    return undefined;
  }
  return Array.isArray(tools)
    ? normalizeTools(tools)
    : await normalizeFileList(tools, normalizeTools);
}

export async function loadHandoffs(
  handoffsConfig?: string | Array<Agent<any, any> | Handoff<any, any> | HandoffDefinition>,
): Promise<Array<Agent<any, any> | Handoff<any, any>> | undefined> {
  const handoffs = readList(handoffsConfig, 'handoffs', 'handoff definitions');
  if (!handoffs) {
    return undefined;
  }
  return Array.isArray(handoffs)
    ? normalizeHandoffs(handoffs)
    : await normalizeFileList(handoffs, normalizeHandoffs);
}

export async function loadInputGuardrails(
  guardrailsConfig?: string | InputGuardrail[],
): Promise<InputGuardrail[] | undefined> {
  return await readList(guardrailsConfig, 'input guardrails');
}

export async function loadOutputGuardrails(
  guardrailsConfig?: string | OutputGuardrail<any>[],
): Promise<OutputGuardrail<any>[] | undefined> {
  return await readList(guardrailsConfig, 'output guardrails');
}

/**
 * Load a persistent conversation session from config, file export, or factory.
 */
export async function loadSessionDefinition(
  sessionConfig?: OpenAiAgentsSessionConfig,
  context?: any,
): Promise<Session | undefined> {
  if (!sessionConfig) {
    return undefined;
  }

  const resolved = await resolveConfigValue(sessionConfig, 'session', context);
  if (isSessionInstance(resolved)) {
    return resolved;
  }

  if (isSessionDefinition(resolved)) {
    return createSessionFromDefinition(resolved, context);
  }

  throw new Error(
    'Invalid session configuration: expected Session instance, file:// URL, factory, or supported inline definition',
  );
}

/**
 * Load sandbox runtime config from config, file export, or factory.
 */
export async function loadSandboxConfig(
  sandboxConfig?: OpenAiAgentsSandboxConfig,
  context?: any,
): Promise<SandboxRunConfig | undefined> {
  if (!sandboxConfig) {
    return undefined;
  }

  const resolved = await resolveConfigValue<any>(sandboxConfig as any, 'sandbox config', context);
  if (!resolved || typeof resolved !== 'object') {
    throw new Error(
      'Invalid sandbox configuration: expected SandboxRunConfig, file:// URL, factory, or supported inline definition',
    );
  }

  if (isSandboxDefinition(resolved)) {
    return createSandboxConfigFromDefinition(resolved);
  }

  return normalizeSandboxRunConfig(resolved as SandboxRunConfig);
}

/**
 * Create an Agent instance from an inline definition
 */
async function createAgentFromDefinition(definition: AgentDefinition): Promise<Agent<any, any>> {
  try {
    const tools = await normalizeTools(definition.tools);
    const handoffs = await normalizeHandoffs(definition.handoffs);
    const baseConfig = {
      name: definition.name,
      instructions: definition.instructions,
      prompt: definition.prompt,
      model: definition.model,
      modelSettings: resolveModelSettings(definition.modelSettings),
      handoffDescription: definition.handoffDescription,
      handoffOutputTypeWarningEnabled: definition.handoffOutputTypeWarningEnabled,
      outputType: definition.outputType,
      tools: tools ?? (Array.isArray(definition.tools) ? [] : undefined),
      handoffs,
      inputGuardrails: definition.inputGuardrails,
      outputGuardrails: definition.outputGuardrails,
      mcpServers: definition.mcpServers,
      toolUseBehavior: definition.toolUseBehavior,
      resetToolChoice: definition.resetToolChoice,
    };

    const agent =
      definition.type === 'sandbox'
        ? new SandboxAgent({
            ...baseConfig,
            defaultManifest: normalizeManifest(definition.defaultManifest),
            baseInstructions: definition.baseInstructions,
            capabilities: definition.capabilities,
            runAs: definition.runAs,
          })
        : new Agent(baseConfig);

    return agent;
  } catch (error) {
    logger.error('[AgentsLoader] Failed to create agent from definition', {
      name: definition?.name,
      model: definition?.model,
      toolCount: definition?.tools?.length,
      handoffCount: definition?.handoffs?.length,
      error,
    });
    throw new Error(`Failed to create agent from definition: ${error}`);
  }
}

/**
 * Check if a value is an Agent instance
 */
function isAgentInstance(value: any): value is Agent<any, any> {
  return value instanceof Agent;
}

function isToolInstance(value: unknown): value is OpenAiTool<any> {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    typeof (value as OpenAiTool<any>).type === 'string'
  );
}

function isHandoffInstance(value: unknown): value is Handoff<any, any> {
  return (
    !!value &&
    typeof value === 'object' &&
    'agent' in value &&
    'getHandoffAsFunctionTool' in value &&
    typeof (value as Handoff<any, any>).getHandoffAsFunctionTool === 'function'
  );
}

async function normalizeTools(
  definitions?: Array<OpenAiTool<any> | ToolDefinition>,
): Promise<OpenAiTool<any>[] | undefined> {
  if (!definitions?.length) {
    return undefined;
  }

  return definitions.map((definition) => {
    if (isToolInstance(definition)) {
      return definition;
    }

    return tool({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      strict: definition.strict ?? true,
      deferLoading: definition.deferLoading,
      execute:
        typeof definition.execute === 'function'
          ? definition.execute
          : async () => definition.execute,
    });
  });
}

async function normalizeHandoffs(
  definitions?: Array<Agent<any, any> | Handoff<any, any> | HandoffDefinition>,
): Promise<Array<Agent<any, any> | Handoff<any, any>> | undefined> {
  if (!definitions?.length) {
    return undefined;
  }

  return Promise.all(
    definitions.map(async (definition) => {
      if (isAgentInstance(definition) || isHandoffInstance(definition)) {
        return definition;
      }

      const agent = await loadAgentDefinition(definition.agent);
      if (!definition.description) {
        return agent;
      }

      return handoff(agent, {
        toolDescriptionOverride: definition.description,
      });
    }),
  );
}

export function loadValueFromFile<T>(filePath: string, label: string): Promise<T> {
  return readExport(filePath, label, (value) => value as T);
}

async function readExport<T>(
  filePath: string,
  label: string,
  read: (value: unknown, resolvedPath: string) => T,
): Promise<T> {
  const resolvedPath = resolveFilePath(filePath);
  logger.debug(`[AgentsLoader] Loading ${label} from resolved path`, { path: resolvedPath });

  try {
    const module = await importModule(resolvedPath);
    return read(module.default || module, resolvedPath);
  } catch (error) {
    logger.error(`[AgentsLoader] Failed to load ${label} from file`, {
      path: resolvedPath,
      error,
    });
    throw new Error(`Failed to load ${label} from ${resolvedPath}: ${error}`);
  }
}

/**
 * Resolve file:// path to absolute file system path
 */
function resolveFilePath(filePath: string): string {
  // Remove file:// prefix
  const cleanPath = filePath.replace(/^file:\/\//, '');

  // If it's already absolute, return it
  if (path.isAbsolute(cleanPath)) {
    return cleanPath;
  }

  // Otherwise, resolve relative to current working directory
  const basePath = cliState.basePath || process.cwd();
  const resolvedPath = path.resolve(basePath, cleanPath);

  logger.debug('[AgentsLoader] Resolved file path', {
    original: filePath,
    basePath,
    resolved: resolvedPath,
  });

  return resolvedPath;
}

async function resolveConfigValue<T>(
  config: T | string | ((context?: any) => T | Promise<T>),
  label: string,
  context?: any,
): Promise<T> {
  let resolved = config;

  if (typeof resolved === 'string' && resolved.startsWith('file://')) {
    resolved = await loadValueFromFile<any>(resolved, label);
  }

  if (typeof resolved === 'function') {
    return await (resolved as (context?: any) => T | Promise<T>)(context);
  }

  return resolved as T;
}

function isSessionInstance(value: unknown): value is Session {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as Session).getSessionId === 'function' &&
    typeof (value as Session).getItems === 'function' &&
    typeof (value as Session).addItems === 'function' &&
    typeof (value as Session).popItem === 'function' &&
    typeof (value as Session).clearSession === 'function'
  );
}

function isSessionDefinition(value: unknown): value is OpenAiAgentsSessionDefinition {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    ['memory', 'openai-conversations', 'openai-responses-compaction'].includes(
      String((value as { type?: unknown }).type),
    )
  );
}

async function createSessionFromDefinition(
  definition: OpenAiAgentsSessionDefinition,
  context?: any,
): Promise<Session> {
  switch (definition.type) {
    case 'memory': {
      const { type: _type, ...options } = definition;
      return new MemorySession(options);
    }
    case 'openai-conversations': {
      const { type: _type, ...options } = definition;
      return new OpenAIConversationsSession(options);
    }
    case 'openai-responses-compaction': {
      const { type: _type, underlyingSession, ...options } = definition;
      const resolvedUnderlyingSession = await loadSessionDefinition(underlyingSession, context);
      return new OpenAIResponsesCompactionSession({
        ...options,
        ...(resolvedUnderlyingSession ? { underlyingSession: resolvedUnderlyingSession } : {}),
      });
    }
  }

  throw new Error(`Unsupported session type: ${(definition as { type?: string }).type}`);
}

function isSandboxDefinition(value: unknown): value is OpenAiAgentsSandboxDefinition {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    ['unix-local', 'docker'].includes(String((value as { type?: unknown }).type))
  );
}

function createSandboxConfigFromDefinition(
  definition: OpenAiAgentsSandboxDefinition,
): SandboxRunConfig {
  const { type, clientOptions, manifest, ...runConfig } = definition;
  const client =
    type === 'docker'
      ? new DockerSandboxClient(clientOptions)
      : new UnixLocalSandboxClient(clientOptions);

  return {
    ...runConfig,
    client,
    ...(manifest ? { manifest: normalizeManifest(manifest) } : {}),
  };
}

function normalizeSandboxRunConfig(config: SandboxRunConfig): SandboxRunConfig {
  return {
    ...config,
    ...(config.manifest ? { manifest: normalizeManifest(config.manifest) } : {}),
  };
}

function normalizeManifest(manifest: unknown): Manifest | undefined {
  if (!manifest) {
    return undefined;
  }

  return manifest instanceof Manifest ? manifest : new Manifest(manifest as any);
}
