import type {
  AzureChatConfigInput,
  AzureResponsesConfigInput,
} from '../../contracts/providerConfig/azure';
import type { EnvOverrides } from '../../types/env';
import type { MCPConfig } from '../mcp/types';
import type { AssistantFunctionCallback } from '../openai/types';

/**
 * Options for configuring retry behavior
 */
interface RetryOptions {
  /** Maximum number of retry attempts */
  maxRetries: number;
  /** Initial delay in milliseconds before the first retry */
  initialDelayMs?: number;
  /** Maximum delay in milliseconds between retries */
  maxDelayMs?: number;
  /** HTTP status codes that should trigger a retry */
  retryableStatusCodes?: number[];
  /** Error message patterns that should trigger a retry */
  retryableErrorMessages?: string[];
}

type AzureResponseFormatSchema =
  | `file://${string}`
  | {
      type: 'object';
      properties: Record<string, any>;
      required?: string[];
      additionalProperties: false;
      $defs?: Record<string, any>;
    };

export interface AzureCompletionOptions {
  // Azure identity params
  azureClientId?: string;
  azureClientSecret?: string;
  azureTenantId?: string;
  azureAuthorityHost?: string;
  azureTokenScope?: string;
  /** @deprecated Use isReasoningModel instead. Indicates if the model should be treated as a reasoning model */
  o1?: boolean;
  isReasoningModel?: boolean; // Indicates if the model should be treated as a reasoning model (o1, o3-mini, etc.)
  /**
   * Treat a custom-named deployment as Claude Opus 4.7 or later for sampling compatibility
   * (Opus 4.7/4.8/5, Sonnet 5, and Fable/Mythos 5 all reject temperature/top_p/top_k).
   */
  isClaudeOpus47OrLater?: boolean;
  max_completion_tokens?: number; // Maximum number of tokens to generate for reasoning models

  // Azure cognitive services params
  deployment_id?: string;
  dataSources?: any;

  // Promptfoo supported params
  cost?: number;
  inputCost?: number;
  outputCost?: number;
  apiHost?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  apiKeyEnvar?: string;
  apiVersion?: string;
  headers?: { [key: string]: string };

  // System prompt for chat models
  systemPrompt?: string;

  // OpenAI params
  /** Output vector size for embeddings from text-embedding-3 and later models. */
  dimensions?: number;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  best_of?: number;
  functions?:
    | AzureChatConfigInput['functions']
    | {
        name: string;
        description?: string;
        parameters: any;
      }[];
  function_call?: 'none' | 'auto' | { name: string };
  tools?:
    | AzureChatConfigInput['tools']
    | AzureResponsesConfigInput['tools']
    | {
        type: string;
        function: {
          name: string;
          description?: string;
          parameters: any;
        };
      }[];
  tool_choice?:
    | AzureChatConfigInput['tool_choice']
    | AzureResponsesConfigInput['tool_choice']
    | 'none'
    | 'auto'
    | 'required'
    | { type: 'function'; function?: { name: string } }
    | { type: 'function'; name: string };
  response_format?:
    | AzureChatConfigInput['response_format']
    | `file://${string}`
    | { type: 'json_object' }
    | {
        type: 'json_schema';
        json_schema: {
          name: string;
          strict: boolean;
          schema: AzureResponseFormatSchema;
        };
      };
  stop?: AzureChatConfigInput['stop'];
  seed?: number;
  reasoning_effort?: AzureChatConfigInput['reasoning_effort'];
  /**
   * Controls the verbosity of the model's responses. Only used for reasoning models (GPT-5, o1, o3, etc.).
   */
  verbosity?: 'low' | 'medium' | 'high';

  /**
   * If set, automatically call these functions when the model calls them.
   * Keys are function names, values are either functions or strings (JavaScript code).
   */
  functionToolCallbacks?: Record<string, AssistantFunctionCallback | string>;

  passthrough?: object;
  mcp?: MCPConfig;
}

/**
 * Options shared by Azure chat and responses providers.
 */
export interface AzureChatResponsesOptions extends AzureCompletionOptions {
  prompt_cache_key?: string;
  prompt_cache_options?: AzureChatConfigInput['prompt_cache_options'];
  /** Underlying model ID for request compatibility and cost estimates when the deployment is aliased. */
  modelName?: string;
  /** Responses only: continue a previously stored response. */
  previous_response_id?: string;
  /**
   * When true, omit hardcoded defaults for temperature, max_tokens, top_p, etc.
   * Only values explicitly set via config or environment variables will be sent.
   */
  omitDefaults?: boolean;
}

/**
 * Options specific to the Azure Responses provider.
 */
export interface AzureResponsesOptions
  extends Omit<AzureChatResponsesOptions, 'response_format' | 'prompt_cache_options'> {
  prompt_cache_options?: AzureResponsesConfigInput['prompt_cache_options'];
  reasoning?: AzureResponsesConfigInput['reasoning'];
  response_format?:
    | AzureResponsesConfigInput['response_format']
    | AzureCompletionOptions['response_format']
    | {
        /** Flattened schema format accepted by Azure Responses. */
        type: 'json_schema';
        name?: string;
        schema: AzureResponseFormatSchema;
      };
  /**
   * Specifies the latency tier used to process the request.
   */
  service_tier?: 'auto' | 'default' | 'flex' | 'priority' | null;
}

export interface AzureModelCost {
  id: string;
  cost: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheReadAudio?: number;
    cacheReadImage?: number;
    audioInput?: number;
    audioOutput?: number;
    imageInput?: number;
    imageOutput?: number;
    priorityMultiplier?: number;
    longContext?: {
      threshold: number;
      input: number;
      output: number;
      cacheRead?: number;
    };
  };
}

export type AzureAssistantOptions = AzureCompletionOptions & {
  reasoning?: AzureResponsesConfigInput['reasoning'];
  prompt_cache_key?: string;
  prompt_cache_options?: AzureResponsesConfigInput['prompt_cache_options'];
  // Preserve the legacy Azure assistant options independently of the retired SDK.
  model?: string;
  name?: string | null;
  description?: string | null;
  instructions?: string | null;
  tools?: (
    | { type: 'code_interpreter' }
    | { type: 'retrieval' }
    | {
        type: 'function';
        function: {
          name: string;
          description: string;
          parameters: unknown;
        };
      }
  )[];
  fileIds?: string[];
  metadata?: Record<string, string> | null;
  /**
   * If set, automatically call these functions when the assistant activates
   * these function tools.
   */
  functionToolCallbacks?: Record<string, AssistantFunctionCallback | string>;
  /**
   * Model to use for the assistant.
   */
  modelName?: string;
  /**
   * Tool resources configuration, including vector store IDs.
   */
  tool_resources?: {
    file_search?: {
      vector_store_ids?: string[];
    };
  };
  /**
   * Maximum timeout in milliseconds for API client requests
   */
  timeoutMs?: number;
  /**
   * Maximum time in milliseconds to poll for a run to complete before timing out
   */
  maxPollTimeMs?: number;
  /** Foundry: maximum callback batches; defaults to 8 (valid range 1–64). */
  maxToolIterations?: number;
  /**
   * Configuration for network request retry behavior
   */
  retryOptions?: RetryOptions;
};

export interface AzureProviderOptions<
  TConfig extends AzureCompletionOptions | AzureResponsesOptions = AzureCompletionOptions,
> {
  config?: TConfig;
  id?: string;
  env?: EnvOverrides;
}

export interface AzureAssistantProviderOptions {
  config?: AzureAssistantOptions & { projectUrl?: string };
  id?: string;
  env?: EnvOverrides;
  /** Azure AI Project URL for Foundry agent provider */
}

// =============================================================================
// Azure MAI Image Generation Types
// =============================================================================

/**
 * Configuration options for Microsoft MAI image generation models served from
 * the Foundry `/mai/v1/images/generations` route (e.g. `MAI-Image-2.5`).
 *
 * @see https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-mai
 */
export interface AzureImageOptions extends AzureCompletionOptions {
  /**
   * Output image width in pixels. Minimum 768; `width * height` must not exceed
   * 1,048,576 (1024x1024). Defaults to 1024.
   */
  width?: number;
  /**
   * Output image height in pixels. Minimum 768; `width * height` must not exceed
   * 1,048,576 (1024x1024). Defaults to 1024.
   */
  height?: number;
  /**
   * MAI model id used only for cost reporting (e.g. `MAI-Image-2.5`). Azure
   * deployment names can't contain the dots in model ids, so set this when your
   * deployment name differs from the model id. Defaults to the deployment name.
   */
  model?: string;
  /**
   * Override the request path. Defaults to `/mai/v1/images/generations`.
   */
  apiPath?: string;
}

// =============================================================================
// Azure Speech Transcription Types (MAI-Transcribe)
// =============================================================================

/**
 * Options for Microsoft MAI-Transcribe models served by the Azure Speech
 * transcription API (`/speechtotext/transcriptions:transcribe`).
 *
 * @see https://learn.microsoft.com/azure/ai-services/speech-service/mai-transcribe
 */
export interface AzureTranscriptionOptions
  extends Pick<
    AzureCompletionOptions,
    | 'apiBaseUrl'
    | 'apiHost'
    | 'apiKey'
    | 'apiKeyEnvar'
    | 'azureAuthorityHost'
    | 'azureClientId'
    | 'azureClientSecret'
    | 'azureTenantId'
    | 'azureTokenScope'
    | 'headers'
  > {
  /**
   * Speech transcription API version. Defaults to `2025-10-15`; earlier versions
   * ignore the MAI model selection and fall back to standard transcription.
   */
  apiVersion?: string;
  /** One locale hint such as `en`. Omit to let the model detect the language. */
  locales?: string[];
  /** Keyword-biasing terms sent as `phraseList.phrases`. */
  phraseList?: string[];
  /** Enable speaker diarization. An object is sent as the `diarization` definition. */
  diarization?: boolean | { enabled?: boolean; maxSpeakers?: number };
  /** Timing detail returned in `metadata.phrases`. */
  timestamps?: 'none' | 'segment' | 'word';
  /** `clean` removes filler words; `verbatim` (the service default) keeps them. */
  transcribeStyle?: 'clean' | 'verbatim';
  /** Additional transcription definition fields, merged into the request definition. */
  passthrough?: Record<string, unknown>;
}

// =============================================================================
// Azure Video Generation Types (Sora)
// =============================================================================

/**
 * Valid Azure Sora video dimensions as width x height strings
 */
export type AzureVideoSize =
  | '480x480'
  | '854x480'
  | '720x720'
  | '1280x720'
  | '1080x1080'
  | '1920x1080';

/**
 * Valid Azure Sora video durations in seconds
 */
export type AzureVideoDuration = 5 | 10 | 15 | 20;

/**
 * Azure video job status values
 */
export type AzureVideoStatus =
  | 'queued'
  | 'preprocessing'
  | 'running'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

/**
 * Azure video inpainting item for image-to-video
 */
export interface AzureVideoInpaintItem {
  frame_index: number;
  type: 'image' | 'video';
  file_name: string;
  crop_bounds?: {
    left_fraction: number;
    top_fraction: number;
    right_fraction: number;
    bottom_fraction: number;
  };
}

/**
 * Configuration options for Azure video generation (Sora)
 */
export interface AzureVideoOptions extends AzureCompletionOptions {
  // Video parameters (Azure uses different names than OpenAI)
  width?: number; // 480, 720, 854, 1080, 1280, 1920
  height?: number; // 480, 720, 1080
  n_seconds?: AzureVideoDuration; // 5, 10, 15, 20
  n_variants?: number; // Number of video variants to generate (default: 1)

  // Image-to-video inpainting
  inpaint_items?: AzureVideoInpaintItem[];

  // Polling configuration
  poll_interval_ms?: number; // Default: 10000 (10 seconds)
  max_poll_time_ms?: number; // Default: 600000 (10 minutes)

  // Output options
  download_thumbnail?: boolean; // Default: true
}

/**
 * Azure video generation (individual video within a job)
 */
export interface AzureVideoGeneration {
  object: 'video.generation';
  id: string;
  job_id: string;
  created_at: number;
  width: number;
  height: number;
  n_seconds: number;
  prompt: string;
}

/**
 * Azure video job response structure
 */
export interface AzureVideoJob {
  object: 'video.generation.job';
  id: string;
  status: AzureVideoStatus;
  created_at: number;
  finished_at: number | null;
  expires_at: number | null;
  generations: AzureVideoGeneration[];
  prompt: string;
  model: string;
  n_variants: number;
  n_seconds: number;
  height: number;
  width: number;
  inpaint_items: AzureVideoInpaintItem[] | null;
  failure_reason: string | null;
}
