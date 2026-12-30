import { describe, expect, expectTypeOf, it } from 'vitest';
import * as workspaceApiCommon from '../../packages/contracts/src/api/common';
import * as workspaceApiUser from '../../packages/contracts/src/api/user';
import * as workspaceBlobs from '../../packages/contracts/src/blobs';
import * as workspaceCompletionDetails from '../../packages/contracts/src/completionDetails';
import * as workspaceEnv from '../../packages/contracts/src/env';
import * as workspaceIndex from '../../packages/contracts/src/index';
import * as workspacePrompts from '../../packages/contracts/src/prompts';
import * as workspaceAnthropic from '../../packages/contracts/src/providerConfig/anthropic';
import * as workspaceAuth from '../../packages/contracts/src/providerConfig/auth';
import * as workspaceAzure from '../../packages/contracts/src/providerConfig/azure';
import * as workspaceBedrock from '../../packages/contracts/src/providerConfig/bedrock';
import * as workspaceCustomCode from '../../packages/contracts/src/providerConfig/customCode';
import * as workspaceGoogle from '../../packages/contracts/src/providerConfig/google';
import * as workspaceHttp from '../../packages/contracts/src/providerConfig/http';
import * as workspaceHttpAuth from '../../packages/contracts/src/providerConfig/httpAuth';
import * as workspaceHttpMultipart from '../../packages/contracts/src/providerConfig/httpMultipart';
import * as workspaceHttpSignature from '../../packages/contracts/src/providerConfig/httpSignature';
import * as workspaceHttpTls from '../../packages/contracts/src/providerConfig/httpTls';
import * as workspaceLiteLLM from '../../packages/contracts/src/providerConfig/litellm';
import * as workspaceMcp from '../../packages/contracts/src/providerConfig/mcp';
import * as workspaceOpenAI from '../../packages/contracts/src/providerConfig/openai';
import * as workspaceProviderShared from '../../packages/contracts/src/providerConfig/shared';
import * as workspaceVertexResponses from '../../packages/contracts/src/providerConfig/vertexResponses';
import * as workspaceVertexResponsesModel from '../../packages/contracts/src/providerConfig/vertexResponsesModel';
import * as workspaceWebSocket from '../../packages/contracts/src/providerConfig/websocket';
import * as workspaceProviders from '../../packages/contracts/src/providers';
import * as workspaceShared from '../../packages/contracts/src/shared';
import * as workspaceTraceProviderEndpoint from '../../packages/contracts/src/traceProviderEndpoint';
import * as workspaceTransform from '../../packages/contracts/src/transform';
import * as workspaceValidatorPrompts from '../../packages/contracts/src/validators/prompts';
import * as workspaceValidatorShared from '../../packages/contracts/src/validators/shared';
import * as contracts from '../../src/contracts';
import * as contractsApiCommon from '../../src/contracts/api/common';
import * as contractsApiUser from '../../src/contracts/api/user';
import * as contractsBlobs from '../../src/contracts/blobs';
import * as contractsCompletionDetails from '../../src/contracts/completionDetails';
import * as contractsEnv from '../../src/contracts/env';
import * as contractsIndex from '../../src/contracts/index';
import * as contractsPrompts from '../../src/contracts/prompts';
import * as contractsAnthropic from '../../src/contracts/providerConfig/anthropic';
import * as contractsAuth from '../../src/contracts/providerConfig/auth';
import * as contractsAzure from '../../src/contracts/providerConfig/azure';
import * as contractsBedrock from '../../src/contracts/providerConfig/bedrock';
import * as contractsCustomCode from '../../src/contracts/providerConfig/customCode';
import * as contractsGoogle from '../../src/contracts/providerConfig/google';
import * as contractsHttp from '../../src/contracts/providerConfig/http';
import * as contractsHttpAuth from '../../src/contracts/providerConfig/httpAuth';
import * as contractsHttpMultipart from '../../src/contracts/providerConfig/httpMultipart';
import * as contractsHttpSignature from '../../src/contracts/providerConfig/httpSignature';
import * as contractsHttpTls from '../../src/contracts/providerConfig/httpTls';
import * as contractsLiteLLM from '../../src/contracts/providerConfig/litellm';
import * as contractsMcp from '../../src/contracts/providerConfig/mcp';
import * as contractsOpenAI from '../../src/contracts/providerConfig/openai';
import * as contractsProviderShared from '../../src/contracts/providerConfig/shared';
import * as contractsVertexResponses from '../../src/contracts/providerConfig/vertexResponses';
import * as contractsVertexResponsesModel from '../../src/contracts/providerConfig/vertexResponsesModel';
import * as contractsWebSocket from '../../src/contracts/providerConfig/websocket';
import * as contractsProviders from '../../src/contracts/providers';
import * as contractsShared from '../../src/contracts/shared';
import * as contractsTraceProviderEndpoint from '../../src/contracts/traceProviderEndpoint';
import * as contractsTransform from '../../src/contracts/transform';
import * as contractsValidatorPrompts from '../../src/contracts/validators/prompts';
import * as contractsValidatorShared from '../../src/contracts/validators/shared';

describe('contracts workspace compatibility', () => {
  const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['public barrel', contracts, workspaceIndex],
    ['completionDetails', contractsCompletionDetails, workspaceCompletionDetails],
    ['providerConfig/anthropic', contractsAnthropic, workspaceAnthropic],
    ['providerConfig/azure', contractsAzure, workspaceAzure],
    ['providerConfig/bedrock', contractsBedrock, workspaceBedrock],
    ['providerConfig/customCode', contractsCustomCode, workspaceCustomCode],
    ['providerConfig/websocket', contractsWebSocket, workspaceWebSocket],
    ['providerConfig/google', contractsGoogle, workspaceGoogle],
    ['providerConfig/litellm', contractsLiteLLM, workspaceLiteLLM],
    ['providerConfig/vertexResponses', contractsVertexResponses, workspaceVertexResponses],
    [
      'providerConfig/vertexResponsesModel',
      contractsVertexResponsesModel,
      workspaceVertexResponsesModel,
    ],
    ['providerConfig/shared', contractsProviderShared, workspaceProviderShared],
    ['index', contractsIndex, workspaceIndex],
    ['providerConfig/mcp', contractsMcp, workspaceMcp],
    ['providerConfig/openai', contractsOpenAI, workspaceOpenAI],
    ['providerConfig/httpTls', contractsHttpTls, workspaceHttpTls],
    ['providerConfig/httpSignature', contractsHttpSignature, workspaceHttpSignature],
    ['providerConfig/httpMultipart', contractsHttpMultipart, workspaceHttpMultipart],
    ['providerConfig/httpAuth', contractsHttpAuth, workspaceHttpAuth],
    ['providerConfig/http', contractsHttp, workspaceHttp],
    ['providerConfig/auth', contractsAuth, workspaceAuth],
    ['api/common', contractsApiCommon, workspaceApiCommon],
    ['api/user', contractsApiUser, workspaceApiUser],
    ['blobs', contractsBlobs, workspaceBlobs],
    ['env', contractsEnv, workspaceEnv],
    ['prompts', contractsPrompts, workspacePrompts],
    ['providers', contractsProviders, workspaceProviders],
    ['shared', contractsShared, workspaceShared],
    ['traceProviderEndpoint', contractsTraceProviderEndpoint, workspaceTraceProviderEndpoint],
    ['transform', contractsTransform, workspaceTransform],
    ['validators/prompts', contractsValidatorPrompts, workspaceValidatorPrompts],
    ['validators/shared', contractsValidatorShared, workspaceValidatorShared],
  ];

  it.each(pairs)('%s re-exports the same runtime symbols and instances', (_, shim, workspace) => {
    const workspaceKeys = Object.keys(workspace).sort();
    expect(Object.keys(shim).sort()).toEqual(workspaceKeys);

    for (const key of workspaceKeys) {
      expect(shim[key], key).toBe(workspace[key]);
    }
  });

  it('keeps type-only modules free of runtime exports', () => {
    for (const module of [contractsBlobs, workspaceBlobs, contractsPrompts, workspacePrompts]) {
      expect(Object.keys(module)).toEqual([]);
    }
  });

  it('preserves blob, prompt, and provider types through the compatibility modules', () => {
    expectTypeOf<contractsBlobs.BlobRef>().toEqualTypeOf<workspaceBlobs.BlobRef>();

    expectTypeOf<contractsPrompts.MinimalApiProvider>().toEqualTypeOf<workspacePrompts.MinimalApiProvider>();
    expectTypeOf<contractsPrompts.PromptContent>().toEqualTypeOf<workspacePrompts.PromptContent>();
    expectTypeOf<contractsPrompts.PromptConfig>().toEqualTypeOf<workspacePrompts.PromptConfig>();
    expectTypeOf<contractsPrompts.PromptFunctionContext>().toEqualTypeOf<workspacePrompts.PromptFunctionContext>();
    expectTypeOf<contractsPrompts.PromptFunctionResult>().toEqualTypeOf<workspacePrompts.PromptFunctionResult>();
    expectTypeOf<contractsPrompts.PromptFunction>().toEqualTypeOf<workspacePrompts.PromptFunction>();
    expectTypeOf<contractsPrompts.Prompt>().toEqualTypeOf<workspacePrompts.Prompt>();

    expectTypeOf<contractsProviders.ChatMessage>().toEqualTypeOf<workspaceProviders.ChatMessage>();
    expectTypeOf<contractsProviders.ModerationFlag>().toEqualTypeOf<workspaceProviders.ModerationFlag>();
    expectTypeOf<contractsProviders.ProviderModerationResponse>().toEqualTypeOf<workspaceProviders.ProviderModerationResponse>();
    expectTypeOf<contractsProviders.GuardrailResponse>().toEqualTypeOf<workspaceProviders.GuardrailResponse>();
    expectTypeOf<contractsProviders.ImageOutput>().toEqualTypeOf<workspaceProviders.ImageOutput>();
    expectTypeOf<contractsProviders.ProviderResponse>().toEqualTypeOf<workspaceProviders.ProviderResponse>();
    expectTypeOf<contractsProviders.ProviderEmbeddingResponse>().toEqualTypeOf<workspaceProviders.ProviderEmbeddingResponse>();
    expectTypeOf<contractsProviders.ProviderSimilarityResponse>().toEqualTypeOf<workspaceProviders.ProviderSimilarityResponse>();
    expectTypeOf<contractsProviders.ProviderClassificationResponse>().toEqualTypeOf<workspaceProviders.ProviderClassificationResponse>();
    expectTypeOf<contractsProviders.FunctionToolCallValidator>().toEqualTypeOf<workspaceProviders.FunctionToolCallValidator>();
  });

  it('preserves portable types through both public barrels', () => {
    expectTypeOf<contracts.BlobRef>().toEqualTypeOf<workspaceIndex.BlobRef>();
    expectTypeOf<contracts.Prompt>().toEqualTypeOf<workspaceIndex.Prompt>();
    expectTypeOf<contracts.ProviderResponse>().toEqualTypeOf<workspaceIndex.ProviderResponse>();
    expectTypeOf<contractsIndex.BlobRef>().toEqualTypeOf<workspaceIndex.BlobRef>();
    expectTypeOf<contractsIndex.Prompt>().toEqualTypeOf<workspaceIndex.Prompt>();
    expectTypeOf<contractsIndex.ProviderResponse>().toEqualTypeOf<workspaceIndex.ProviderResponse>();
  });

  it('keeps the trace credential matcher available only through its deep module', () => {
    expect(contractsTraceProviderEndpoint.TRACE_CREDENTIAL_PATH_SEGMENT).toBeInstanceOf(RegExp);

    for (const barrel of [contracts, contractsIndex, workspaceIndex]) {
      expect(barrel).not.toHaveProperty('TRACE_CREDENTIAL_PATH_SEGMENT');
    }
  });
});
