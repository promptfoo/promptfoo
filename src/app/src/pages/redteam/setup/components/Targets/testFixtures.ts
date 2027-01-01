export function localModelTarget(type: 'llamafile' | 'vllm' | 'text-generation-webui') {
  return {
    id: 'openai:chat',
    label: 'Local target',
    config: {
      type,
      model: 'tenant/model:Q4',
      apiBaseUrl: 'https://local.example.test/v1',
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      useDefaultApiKey: '{{ env.LOCAL_SOURCE }}',
      stop: ['<end>'],
    },
  };
}
