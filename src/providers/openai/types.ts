import { type OpenAiFunction, type OpenAiTool } from './util';
import type OpenAI from 'openai';

import type { MCPConfig } from '../mcp/types';

/**
 * Context provided to function callbacks for assistant providers
 */
export interface CallbackContext {
  /** The thread ID for the current conversation */
  threadId: string;
  /** The run ID for the current execution */
  runId: string;
  /** The assistant ID being used */
  assistantId: string;
  /** The provider type (e.g., 'openai', 'azure') */
  provider: string;
  /** Caller cancellation signal, when supported by the provider (including Azure Foundry). */
  abortSignal?: AbortSignal;
}

/**
 * Function callback that can receive context about the current assistant execution
 *
 * @param args - Function arguments. OpenAI Assistant provider passes parsed objects,
 *               Azure Assistant provider passes raw JSON strings.
 * @param context - Optional execution context with thread/run/assistant information
 */
export type AssistantFunctionCallback = (args: any, context?: CallbackContext) => Promise<string>;

export interface OpenAiSharedOptions {
  apiKey?: string;
  apiKeyEnvar?: string;
  apiKeyRequired?: boolean;
  /** Allow OPENAI_API_KEY when no credential variable is selected. */
  useDefaultApiKey?: boolean;
  apiHost?: string;
  apiBaseUrl?: string;
  organization?: string;
  /** Custom per-token cost override for both input and output tokens. */
  cost?: number;
  /** Custom per-token input cost override. Takes precedence over cost. */
  inputCost?: number;
  /** Custom per-token output cost override. Takes precedence over cost. */
  outputCost?: number;
  /** Custom per-token audio cost override for both audio input and output tokens. */
  audioCost?: number;
  /** Custom per-token audio input cost override. Takes precedence over audioCost. */
  audioInputCost?: number;
  /** Custom per-token audio output cost override. Takes precedence over audioCost. */
  audioOutputCost?: number;
  headers?: { [key: string]: string };
  /** defaults to 4; set to 0 to disable retries; negative values are clamped to 0. */
  maxRetries?: number;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | null;

/**
 * Configuration options for OpenAI reasoning models, including o-series and GPT-5 models.
 *
 * See the [reasoning models guide](https://platform.openai.com/docs/guides/reasoning).
 */
export interface Reasoning {
  /** Controls which reasoning items are rendered back to the model on later turns. */
  context?: 'auto' | 'current_turn' | 'all_turns' | null;

  /**
   * **o-series models only**
   *
   * Constraints effort on reasoning for
   * [reasoning models](https://platform.openai.com/docs/guides/reasoning). Supported
   * values are `low`, `medium`, and `high` for o-series models. Reducing reasoning
   * effort can result in faster responses and fewer tokens used on reasoning in a response.
   */
  effort?: ReasoningEffort;

  /** Selects standard reasoning or GPT-5.6 Pro mode. */
  mode?: 'standard' | 'pro' | null;

  /**
   * A summary of the reasoning performed by the model. This can be useful for
   * debugging and understanding the model's reasoning process. One of `auto`,
   * `concise`, or `detailed`.
   */
  summary?: 'auto' | 'concise' | 'detailed' | null;
}

/**
 * Shared reasoning effort options for GPT models. Accepted values vary by model;
 * Astra's runtime validation rejects `none` and `minimal` from this shared union.
 */
export type GPT5ReasoningEffort = Exclude<ReasoningEffort, null> | 'minimal' | 'xhigh' | 'max';

export type GPT5Reasoning = Omit<Reasoning, 'effort'> & {
  effort?: GPT5ReasoningEffort;
};

/** Verbosity level supported by GPT-5 models */
export type GPT5Verbosity = 'low' | 'medium' | 'high';

// OpenAI MCP tool configuration for Responses API
export interface OpenAiMCPTool {
  type: 'mcp';
  server_label: string;
  server_url: string;
  require_approval?:
    | 'never'
    | {
        never?: {
          tool_names: string[];
        };
      };
  allowed_tools?: string[];
  headers?: Record<string, string>;
}

// Responses API specific tool types
export interface OpenAiWebSearchTool extends Omit<OpenAI.Responses.WebSearchTool, 'type'> {
  type: OpenAI.Responses.WebSearchTool['type'] | OpenAI.Responses.WebSearchPreviewTool['type'];
  external_web_access?: boolean;
  return_token_budget?: 'default' | 'unlimited';
}

export interface OpenAiCodeInterpreterTool {
  type: 'code_interpreter';
  container?: {
    type: 'auto' | string;
  };
}

export type OpenAiPromptCacheRetention = 'in_memory' | '24h' | null;

export interface OpenAiPromptCacheOptions {
  mode?: 'implicit' | 'explicit';
  ttl?: '30m';
}

export type OpenAiCompletionOptions = OpenAiSharedOptions & {
  temperature?: number;
  max_completion_tokens?: number;
  max_tokens?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  best_of?: number;
  functions?: OpenAiFunction[];
  function_call?: 'none' | 'auto' | { name: string };
  tools?: (OpenAiTool | OpenAiMCPTool | OpenAiWebSearchTool | OpenAiCodeInterpreterTool)[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function?: { name: string } };
  tool_resources?: Record<string, any>;
  showThinking?: boolean;
  response_format?:
    | {
        type: 'json_object';
      }
    | {
        type: 'json_schema';
        json_schema: {
          name: string;
          strict: boolean;
          schema: {
            type: 'object';
            properties: Record<string, any>;
            required?: string[];
            additionalProperties: false;
          };
        };
      };
  stop?: string[];
  seed?: number;
  passthrough?: object;
  /** Override reasoning request shaping for an OpenAI-compatible chat or responses deployment. */
  isReasoningModel?: boolean;
  prompt_cache_key?: string;
  prompt_cache_options?: OpenAiPromptCacheOptions;
  prompt_cache_retention?: OpenAiPromptCacheRetention;
  safety_identifier?: string;
  reasoning_effort?: GPT5ReasoningEffort;
  reasoning?: Reasoning | GPT5Reasoning;
  service_tier?:
    | ('auto' | 'default' | 'fast' | 'flex' | 'priority' | 'premium' | 'ultrafast')
    | null;
  modalities?: string[];
  audio?: {
    bitrate?: string;
    format?: string | 'wav' | 'mp3' | 'flac' | 'opus' | 'pcm16' | 'aac';
    speed?: number;
    voice?: OpenAI.Chat.Completions.ChatCompletionAudioParam['voice'];
  };

  // Responses API specific options
  access_programs?: {
    cyber?: 'standard' | 'daybreak_blue' | 'daybreak_red';
  };
  instructions?: string;
  max_output_tokens?: number;
  max_tool_calls?: number;
  include?: OpenAI.Responses.ResponseIncludable[] | null;
  metadata?: Record<string, string>;
  parallel_tool_calls?: boolean;
  previous_response_id?: string;
  store?: boolean;
  stream?: boolean;
  truncation?: 'auto' | 'disabled';
  user?: string;
  background?: boolean;
  webhook_url?: string;

  /**
   * If set, automatically call these functions when the assistant activates
   * these function tools.
   */
  functionToolCallbacks?: Record<
    OpenAI.FunctionDefinition['name'],
    AssistantFunctionCallback | string
  >;
  mcp?: MCPConfig;

  /**
   * Controls response verbosity for GPT-5 and GPT-6 models.
   */
  verbosity?: GPT5Verbosity;

  /**
   * When true, omit hardcoded defaults for temperature, max_tokens, top_p, etc.
   * Only values explicitly set via config or environment variables will be sent.
   * Used by proxy providers (e.g. LiteLLM) that want the upstream API/proxy to
   * apply its own defaults.
   */
  omitDefaults?: boolean;
};

// =============================================================================
// Video Generation Types (Sora)
// =============================================================================

/**
 * Supported Sora video models
 */
export type OpenAiVideoModel =
  | 'sora-2'
  | 'sora-2-2025-10-06'
  | 'sora-2-2025-12-08'
  | 'sora-2-pro'
  | 'sora-2-pro-2025-10-06';

/**
 * Supported video sizes (aspect ratios)
 */
export type OpenAiVideoSize =
  | '1280x720'
  | '720x1280'
  | '1792x1024'
  | '1024x1792'
  | '1920x1080'
  | '1080x1920';

/**
 * Sizes accepted when creating a new Sora video.
 */
export type OpenAiVideoCreateSize = OpenAiVideoSize;

/**
 * Valid video duration in seconds (Sora API only accepts these values)
 */
export type OpenAiVideoDuration = 4 | 8 | 12 | 16 | 20;

/**
 * Video generation job status
 */
export type OpenAiVideoStatus = 'queued' | 'in_progress' | 'completed' | 'failed';

/**
 * Video content variants available for download
 */
export type OpenAiVideoVariant = 'video' | 'thumbnail' | 'spritesheet';

/**
 * Configuration options for OpenAI video generation (Sora)
 */
export interface OpenAiVideoOptions extends OpenAiSharedOptions {
  // Model selection
  model?: OpenAiVideoModel;

  // Video parameters
  size?: OpenAiVideoCreateSize;
  seconds?: OpenAiVideoDuration;
  characters?: Array<{ id: string }>;

  // Image-to-video: URL, base64 image data, file path, or an uploaded file ID
  input_reference?: string | { file_id: string } | { image_url: string };

  // Remix mode: ID of previous video to modify
  remix_video_id?: string;

  // Polling configuration
  poll_interval_ms?: number; // Default: 10000 (10 seconds)
  max_poll_time_ms?: number; // Default: 600000 (10 minutes)

  // Output options
  download_thumbnail?: boolean; // Default: true
  download_spritesheet?: boolean; // Default: true
}

/**
 * Sora API video job response
 */
export interface OpenAiVideoJob {
  id: string;
  object: 'video';
  created_at: number;
  status: OpenAiVideoStatus;
  model: string;
  progress?: number; // 0-100
  seconds?: string;
  size?: string;
  error?: {
    message: string;
    code?: string;
  };
}
