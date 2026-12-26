import { readOpenApiOperation } from './openapi-helpers.mjs';
import { smokeAssertions } from './response-contract.mjs';

function usage(message) {
  if (message) {
    console.error(message);
  }
  console.error(
    'Usage: node openapi-operation-to-config.mjs --spec openapi.yaml --operation-id op --base-url-env API_BASE_URL [--token-env API_TOKEN] [--auth-header Authorization] [--auth-prefix Bearer|none|custom] [--label label] [--smoke-assert text] [--output promptfooconfig.yaml]',
  );
  process.exit(1);
}

const {
  args,
  inputs,
  fields: varNames,
  buildHttpConfig,
  bodySample,
  sampleValue,
  varName,
  writeConfig,
} = readOpenApiOperation(usage, true);
const { config: providerConfig, parameterSamples } = buildHttpConfig();
if (!varNames.includes('message')) {
  varNames.push('message');
}
const vars = Object.fromEntries(varNames.map((name) => [name, sampleValue(name)]));
for (const [name, value] of Object.entries(parameterSamples)) {
  if (name in vars) {
    vars[name] = value;
  }
}
for (const name of inputs.bodyFields) {
  const key = varName(name);
  if (key in vars) {
    vars[key] = bodySample(name);
  }
}
const config = {
  description: args.description || `Provider setup generated from ${args['operation-id']}`,
  prompts: ['{{message}}'],
  providers: [{ id: 'https', label: args.label || args['operation-id'], config: providerConfig }],
  tests: [
    {
      description: `${args['operation-id']} responds successfully`,
      vars,
      assert: smokeAssertions(Boolean(inputs.responseMediaEntry), args['smoke-assert']),
    },
  ],
};

writeConfig(config);
