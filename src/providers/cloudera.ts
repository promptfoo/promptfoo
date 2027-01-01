import { getEnvString, getProviderEnvString } from '../envars';
import { OpenAiChatCompletionProvider } from './openai/chat';

import type { ProviderOptions } from '../types/providers';
import type { OpenAiCompletionOptions } from './openai/types';

type ClouderaAiCompletionOptions = OpenAiCompletionOptions & {
  domain?: string;
  namespace?: string;
  endpoint?: string;
};

type ClouderaAiProviderOptions = ProviderOptions & {
  config: ClouderaAiCompletionOptions;
};

export class ClouderaAiChatCompletionProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ClouderaAiProviderOptions) {
    // https://docs.cloudera.com/machine-learning/cloud/ai-inference/topics/ml-caii-openai-inference-protocol-using-curl.html
    const { config, env } = providerOptions;
    let apiBaseUrl = config?.apiBaseUrl;
    if (!apiBaseUrl && !config?.apiHost) {
      const domain = (
        config?.domain ??
        getProviderEnvString(env, 'CDP_DOMAIN') ??
        getEnvString('CDP_DOMAIN')
      )?.trim();
      if (!domain || /[@/?#\\\s]/.test(domain) || !URL.canParse(`https://${domain}`)) {
        throw new Error(
          'Cloudera provider requires a domain. Set CDP_DOMAIN environment variable or specify domain, apiBaseUrl, or apiHost in config.',
        );
      }
      const namespace = config?.namespace || 'serving-default';
      const endpoint = config?.endpoint || modelName;
      apiBaseUrl = `https://${domain}/namespaces/${namespace}/endpoints/${endpoint}/v1`;
    }

    super(modelName, {
      ...providerOptions,
      config: {
        ...config,
        apiKeyEnvar: config?.apiKeyEnvar || 'CDP_TOKEN',
        apiBaseUrl,
      },
    });
  }
}
