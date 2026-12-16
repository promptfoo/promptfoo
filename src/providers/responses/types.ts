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
  unfinishedGradingCall?: boolean;
  config: any;
  cached: boolean;
  data: any;
}

export interface ResponseProcessingOptions {
  preserveGradingText?: boolean;
  multiAgent?: boolean;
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
  result: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  refusal: string;
  isRefusal: boolean;
  annotations?: any[];
}
