import type { ChatCompletionMessageToolCall } from 'openai/resources/chat/completions';

import type { FunctionCallbackHandler } from '../functionCallbackUtils';

export interface ProcessorConfig {
  modelName: string;
  providerType: 'openai' | 'azure' | 'xai';
  functionCallbackHandler: FunctionCallbackHandler;
  costCalculator: (
    modelName: string,
    usage: any,
    config?: any,
    responseData?: any,
  ) => number | undefined;
}

export interface ProcessorContext extends ResponseProcessingOptions {
  config: any;
  cached: boolean;
  data: any;
}

export interface ResponseProcessingOptions {
  multiAgent?: boolean;
  binaryRubric?: boolean;
  suppressReasoningOutput?: boolean;
  suppressWebSearchOutput?: boolean;
  emptyLengthError?: string;
  preserveChatDefaults?: boolean;
}

export interface ResponseOutputItem {
  type: string;
  [key: string]: any;
}

export interface ProcessedOutput {
  incompleteAnswer?: boolean;
  result: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  refusal: string;
  isRefusal: boolean;
  annotations?: any[];
}
