import { useState } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import FoundationModelConfiguration from './FoundationModelConfiguration';
import { getVertexTokenLimit, getVertexTokenRoute, transferVertexTokenLimit } from './helpers';
import VertexConfiguration from './VertexConfiguration';

import type { ProviderOptions } from '../../types';

function Editor({
  initial,
  foundation = false,
}: {
  initial: ProviderOptions;
  foundation?: boolean;
}) {
  const [target, setTarget] = useState(initial);

  const updateTarget = (field: string, value: unknown) => {
    setTarget((current) => {
      if (field === 'id' || field === 'config') {
        return { ...current, [field]: value };
      }
      return { ...current, config: { ...current.config, [field]: value } };
    });
  };

  return (
    <>
      {foundation ? (
        <FoundationModelConfiguration
          selectedTarget={target}
          updateCustomTarget={updateTarget}
          providerType="openai"
        />
      ) : (
        <VertexConfiguration selectedTarget={target} updateCustomTarget={updateTarget} />
      )}
      <output data-testid="saved-vertex-target">{JSON.stringify(target)}</output>
    </>
  );
}

function savedTarget(): ProviderOptions {
  return JSON.parse(screen.getByTestId('saved-vertex-target').textContent ?? '');
}

async function replaceText(
  user: ReturnType<typeof userEvent.setup>,
  input: HTMLElement,
  value: string,
) {
  await user.click(input);
  await user.keyboard('{Control>}a{/Control}');
  await user.paste(value);
}

describe('VertexConfiguration', () => {
  it.each(
    [
      { source: 'azure:chat:gpt-4.1', value: 64 },
      { source: 'azureopenai:chat:gpt-4.1', value: 64 },
      { source: 'mistral:mistral-large-latest', value: 64 },
      { source: 'anthropic:messages:claude-sonnet-5-5', value: 64 },
      { source: 'azure:chat:gpt-4.1', value: null },
      { source: 'mistral:mistral-large-latest', value: null },
      { source: 'mistral:mistral-large-latest', value: undefined },
      { source: 'mistral:mistral-large-latest', value: '64' },
    ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
  )(
    'retains the ordinary normal owner $source ($value, $method)',
    async ({ source, value, method }) => {
      const user = userEvent.setup();
      const config = {
        ...(value === undefined ? {} : { max_tokens: value }),
        maxOutputTokens: 160,
        generationConfig: { maxOutputTokens: 48 },
      };
      render(<Editor foundation initial={{ id: source, config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = 'google:gemini-3.8-flash';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({
        id,
        config: {
          maxOutputTokens: 160,
          generationConfig: { maxOutputTokens: value === undefined ? 48 : value },
        },
      });
    },
  );

  it.each(['paste', 'type'])(
    'keeps an ordinary Chat null when migrating to Responses by %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-4.1',
            config: { max_tokens: null, max_output_tokens: 128 },
          }}
        />,
      );
      const input = screen.getByLabelText(/Model ID/);
      const id = 'openai:responses:gpt-6-luna';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config: { max_output_tokens: null } });
    },
  );

  it.each([
    {
      id: 'azure:chat:deployment',
      config: { passthrough: { model: 'gpt-6-luna' } },
      key: 'max_completion_tokens',
    },
    {
      id: 'azureopenai:chat:deployment',
      config: { modelName: 'gpt-6-luna' },
      key: 'max_completion_tokens',
    },
    {
      id: 'azure:chat:deployment',
      config: { modelName: 'gpt-6-astra', passthrough: { model: 'gpt-6-luna' } },
      key: 'max_completion_tokens',
    },
    {
      id: 'azureopenai:chat:deployment',
      config: { modelName: 'gpt-6-luna', passthrough: { model: 'gpt-6-astra' } },
      key: 'max_completion_tokens',
    },
    {
      id: 'azure:chat:gpt-6-luna',
      config: { passthrough: { model: 'gpt-4.1' } },
      key: 'max_tokens',
    },
    {
      id: 'azureopenai:chat:deployment',
      config: { modelName: 'gpt-6-luna', passthrough: { model: {} } },
      key: 'max_completion_tokens',
    },
    { id: 'azure:chat:gpt-5', config: {}, key: 'max_tokens' },
  ])(
    'reopens the Azure effective-model normal field for $id with $config',
    async ({ id, config, key }) => {
      const user = userEvent.setup();
      render(<Editor foundation initial={{ id, config: { ...config, [key]: 64 } }} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      await replaceText(user, cap, '128');
      expect(savedTarget()).toEqual({ id, config: { ...config, [key]: 128 } });
      await user.clear(cap);
      expect(savedTarget()).toEqual({ id, config });
    },
  );

  it.each(['paste', 'type'])('preserves ordinary OpenAI numeric strings by %s', async (method) => {
    const user = userEvent.setup();
    render(
      <Editor
        foundation
        initial={{ id: 'openai:chat:gpt-6-luna', config: { max_completion_tokens: '128' } }}
      />,
    );
    const input = screen.getByLabelText(/Model ID/);
    const id = 'openai:responses:gpt-6-luna';
    if (method === 'type') {
      await user.clear(input);
      await user.type(input, id);
    } else {
      await replaceText(user, input, id);
    }
    await user.tab();
    expect(savedTarget()).toEqual({ id, config: { max_output_tokens: '128' } });
  });

  it('preserves Bedrock numeric strings during an API switch', async () => {
    const user = userEvent.setup();
    const updates: [string, unknown][] = [];
    render(
      <FoundationModelConfiguration
        selectedTarget={{ id: 'bedrock:openai.gpt-oss-120b-1:0', config: { max_tokens: '128' } }}
        updateCustomTarget={(field, value) => {
          updates.push([field, value]);
        }}
        providerType="bedrock"
      />,
    );
    await user.selectOptions(screen.getByLabelText(/Bedrock API/i), 'responses');
    expect(updates).toContainEqual(['config', { max_output_tokens: '128' }]);
  });

  it.each(['paste', 'type'])(
    'keeps the uncapped owner until a Responses-only ID completes by %s',
    async (method) => {
      const user = userEvent.setup();
      const config = { max_completion_tokens: 64, max_output_tokens: 128 };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = 'openai:gpt-5.4-pro';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config });
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      expect(screen.getByLabelText('Max Output Tokens')).toHaveValue(128);
    },
  );

  it.each(
    [
      { id: 'openai:responses:gpt-6-luna', value: '128', key: 'max_output_tokens', expected: 128 },
      { id: 'vertex:claude-sonnet-5-5', value: '128', key: 'max_tokens', expected: 128 },
      {
        id: 'openai:responses:gpt-6-luna',
        value: '{{ budget }}',
        key: 'max_output_tokens',
        expected: '{{ budget }}',
      },
      { id: 'google:gemini-4-argon', value: '128', key: 'maxOutputTokens', expected: '128' },
      { id: 'vertex:gemini-4-argon', value: '128', key: 'maxOutputTokens', expected: '128' },
    ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
  )(
    'preserves numeric-string migration semantics for $id ($method, $value)',
    async ({ id, value, key, expected, method }) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{ id: 'google:gemini-3.8-flash', config: { maxOutputTokens: value } }}
        />,
      );
      const input = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config: { [key]: expected } });
    },
  );

  it.each(
    ['google', 'palm'].flatMap((family) => ['paste', 'type'].map((method) => ({ family, method }))),
  )(
    'preserves the native image provider family cap for $family by $method',
    async ({ family, method }) => {
      const user = userEvent.setup();
      const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = `${family}:gemini-3.1-flash-image`;
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    'google:image:imagen-3.0-generate-002',
    'palm:video:veo-3.1-generate-preview',
    'google:embedding:gemini-embedding-001',
  ])('keeps non-text provider family %s outside native cap migration', (id) => {
    expect(getVertexTokenRoute(id)).toBeUndefined();
  });

  it.each(
    [
      {
        source: 'openai:responses:gpt-6-luna',
        sourceKey: 'max_output_tokens',
        destination: 'openai:chat:gpt-6-luna',
        key: 'max_completion_tokens',
      },
      {
        source: 'openai:gpt-6-luna',
        sourceKey: 'max_output_tokens',
        destination: 'openai:chat:gpt-6-luna',
        key: 'max_completion_tokens',
      },
      {
        source: 'openai:chat:gpt-6-luna',
        sourceKey: 'max_completion_tokens',
        destination: 'openai:responses:gpt-6-luna',
        key: 'max_output_tokens',
      },
      ...['azure', 'azureopenai'].flatMap((family) => [
        {
          source: `${family}:chat:gpt-6-luna`,
          sourceKey: 'max_completion_tokens',
          destination: 'openai:responses:gpt-6-luna',
          key: 'max_output_tokens',
        },
        {
          source: `${family}:responses:gpt-6-luna`,
          sourceKey: 'max_output_tokens',
          destination: 'openai:chat:gpt-6-luna',
          key: 'max_completion_tokens',
        },
      ]),
    ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
  )(
    'retains the provider family null owner from $source by $method',
    async ({ source, sourceKey, destination, key, method }) => {
      const user = userEvent.setup();
      render(
        <Editor foundation initial={{ id: source, config: { [sourceKey]: null, [key]: 128 } }} />,
      );
      const input = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, destination);
      } else {
        await replaceText(user, input, destination);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id: destination, config: { [key]: null } });
    },
  );

  it.each(['paste', 'type'])(
    'preserves the provider family Claude fallback after a null source by %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-6-luna',
            config: {
              max_tokens: 64,
              max_completion_tokens: null,
              max_output_tokens: 256,
              maxOutputTokens: 512,
            },
          }}
        />,
      );
      const input = screen.getByLabelText(/Model ID/);
      const id = 'vertex:claude-sonnet-5-5';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({
        id,
        config: { max_tokens: null, max_output_tokens: 256, maxOutputTokens: 512 },
      });
      expect(getVertexTokenLimit(savedTarget())).toBe(512);
    },
  );

  it.each(
    [
      {
        source: 'google:gemini-3.8-flash',
        id: 'google:gemma-4-31b-it',
        config: { maxOutputTokens: 64 },
        expected: { maxOutputTokens: 64 },
      },
      {
        source: 'google:gemini-3.8-flash',
        id: 'palm:gemini-3.8-flash',
        config: { maxOutputTokens: 64 },
        expected: { maxOutputTokens: 64 },
      },
      {
        source: 'vertex:claude-sonnet-5-5',
        id: 'openai:gpt-5.4-pro',
        config: { max_tokens: 64, max_output_tokens: 128 },
        expected: { max_output_tokens: 64 },
      },
    ].flatMap((row) => ['paste', 'type'].map((method) => ({ ...row, method }))),
  )(
    'uses the canonical provider family cap for $id by $method',
    async ({ source, id, config, expected, method }) => {
      const user = userEvent.setup();
      render(<Editor foundation={source.startsWith('google:')} initial={{ id: source, config }} />);
      const input = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config: expected });
    },
  );

  it.each(
    ['google:gemma-4-31b-it', 'palm:gemini-3.8-flash', 'google:chat-bison'].flatMap((id) =>
      ['paste', 'type'].map((method) => ({ id, method })),
    ),
  )('preserves configured provider family layers for $id by $method', async ({ id, method }) => {
    const user = userEvent.setup();
    const config = { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
    const input = screen.getByLabelText(/Model ID/);
    if (method === 'type') {
      await user.clear(input);
      await user.type(input, id);
    } else {
      await replaceText(user, input, id);
    }
    await user.tab();
    expect(savedTarget()).toEqual({ id, config });
    expect(getVertexTokenLimit(savedTarget())).toBe(id.endsWith('chat-bison') ? 128 : 64);
  });

  it.each(['paste', 'type'])(
    'commits a missing provider family legacy cap on blur by %s',
    async (method) => {
      const user = userEvent.setup();
      const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = 'google:chat-bison';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config: { ...config, maxOutputTokens: 64 } });
    },
  );

  it.each(['paste', 'type'])(
    'preserves a configured provider family legacy null by %s',
    async (method) => {
      const user = userEvent.setup();
      const config = {
        maxOutputTokens: null,
        generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = 'google:chat-bison';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config });
      expect(getVertexTokenLimit(savedTarget())).toBeNull();
    },
  );

  it.each([
    { model: 'gpt-5', method: 'paste' },
    { model: 'gpt-5', method: 'type' },
    { model: 'gpt-4.1', method: 'paste' },
    { model: 'gpt-4.1', method: 'type' },
  ])(
    'preserves a dormant Google completion cap for $model by $method',
    async ({ model, method }) => {
      const user = userEvent.setup();
      const config = { max_completion_tokens: 64 };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = `openai:chat:${model}`;
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id, config });
    },
  );

  it.each(['openai:chat', 'openai:chat:'])(
    'commits a dormant Google completion cap when choosing %s on blur',
    async (id) => {
      const user = userEvent.setup();
      const config = { max_completion_tokens: 64 };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      await user.clear(input);
      await user.type(input, id);
      await user.tab();
      expect(savedTarget()).toEqual({ id, config });
      await user.click(screen.getByText('Advanced Configuration'));
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(64);
    },
  );

  it.each([
    { completion: undefined, method: 'paste' },
    { completion: undefined, method: 'type' },
    { completion: null, method: 'paste' },
    { completion: null, method: 'type' },
    { completion: 72, method: 'paste' },
    { completion: 72, method: 'type' },
  ])(
    'keeps a known external owner over dormant native caps ($method, completion=$completion)',
    async ({ completion, method }) => {
      const user = userEvent.setup();
      const config = {
        max_tokens: 48,
        maxOutputTokens: 128,
        generationConfig: { maxOutputTokens: 64 },
        ...(completion !== undefined && { max_completion_tokens: completion }),
      };
      render(<Editor initial={{ id: 'openai:chat:gpt-5', config }} />);
      const input = screen.getByLabelText(/Model ID/);
      const id = 'google:gemini-3.8-flash';
      if (method === 'type') {
        await user.clear(input);
        await user.type(input, id);
      } else {
        await replaceText(user, input, id);
      }
      await user.tab();
      expect(savedTarget()).toEqual({
        id,
        config: { ...config, generationConfig: { maxOutputTokens: completion ?? 64 } },
      });
      await user.click(screen.getByText('Advanced Configuration'));
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(completion ?? 64);
    },
  );

  it('commits a completed unknown destination from a known external owner on blur', async () => {
    const user = userEvent.setup();
    const config = { max_completion_tokens: 72, max_tokens: 48, maxOutputTokens: 128 };
    render(<Editor initial={{ id: 'openai:chat:gpt-5', config }} />);
    const input = screen.getByLabelText(/Model ID/);
    const id = 'anthropic:messages:claude-sonnet-5-5';
    await user.clear(input);
    await user.type(input, id);
    await user.tab();
    expect(savedTarget()).toEqual({ id, config: { ...config, max_tokens: 72 } });
  });

  it('keeps the draft origin while the optional Chat selector has no final colon', async () => {
    const user = userEvent.setup();
    const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'vertex:chat');
    await user.tab();
    await user.click(model);
    await user.keyboard('{End}:gemini-4-argon');
    await user.tab();
    expect(savedTarget()).toEqual({ id: 'vertex:chat:gemini-4-argon', config });
    expect(
      getVertexTokenLimit({
        ...savedTarget(),
        config: { ...savedTarget().config, generationConfig: { stopSequences: ['END'] } },
      }),
    ).toBeUndefined();
  });

  it.each([
    { raw: undefined, method: 'paste' },
    { raw: undefined, method: 'type' },
    { raw: 48, method: 'paste' },
    { raw: 48, method: 'type' },
    { raw: 64, method: 'paste' },
    { raw: 64, method: 'type' },
  ])('keeps the draft origin through Live ($method, raw=$raw)', async ({ raw, method }) => {
    const user = userEvent.setup();
    const id = 'vertex:gemini-3.8-flash';
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      ...(raw !== undefined && { max_tokens: raw }),
    };
    render(<Editor initial={{ id, config }} />);
    const model = screen.getByLabelText(/Model ID/);
    if (method === 'type') {
      await user.clear(model);
      await user.type(model, 'google:live:gemini-3.8-live');
    } else {
      await replaceText(user, model, 'google:live:gemini-3.8-live');
    }
    await user.tab();
    expect(savedTarget().config).toEqual(config);
    await replaceText(user, model, id);
    await user.tab();
    await replaceText(user, model, 'vertex:claude-sonnet-5-5');
    await user.tab();
    // Returning to native already synchronizes an explicitly configured legacy cap.
    expect(savedTarget().config).toEqual({
      ...config,
      ...(raw !== undefined && { max_tokens: 64 }),
    });
    expect(getVertexTokenLimit(savedTarget())).toBe(raw === undefined ? 128 : 64);
  });

  it.each([
    { raw: undefined, method: 'paste' },
    { raw: undefined, method: 'type' },
    { raw: null, method: 'paste' },
    { raw: null, method: 'type' },
    { raw: 48, method: 'paste' },
    { raw: 48, method: 'type' },
    { raw: 64, method: 'paste' },
    { raw: 64, method: 'type' },
  ])(
    'keeps the ordinary draft origin and dormant cap ($method, raw=$raw)',
    async ({ raw, method }) => {
      const user = userEvent.setup();
      const config = {
        omitDefaults: true,
        max_completion_tokens: 64,
        ...(raw !== undefined && { max_tokens: raw }),
      };
      render(<Editor foundation initial={{ id: 'openai:chat:gpt-4.1', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, 'openai:chat:gpt-4.1-mini');
      } else {
        await replaceText(user, model, 'openai:chat:gpt-4.1-mini');
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id: 'openai:chat:gpt-4.1-mini', config });
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(raw ?? null);
    },
  );

  it.each(['paste', 'type'])(
    'carries the ordinary draft origin into the native layer by %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-4.1',
            config: {
              max_tokens: 32,
              maxOutputTokens: 128,
              generationConfig: { maxOutputTokens: 64 },
            },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, 'vertex:gemini-3.8-flash');
      } else {
        await replaceText(user, model, 'vertex:gemini-3.8-flash');
      }
      await user.tab();
      expect(savedTarget().config).toEqual({
        maxOutputTokens: 128,
        generationConfig: { maxOutputTokens: 32 },
      });
      expect(getVertexTokenLimit(savedTarget())).toBe(32);
    },
  );

  it.each([
    { top: 128, method: 'paste' },
    { top: 128, method: 'type' },
    { top: null, method: 'paste' },
    { top: null, method: 'type' },
    { top: undefined, method: 'paste' },
    { top: undefined, method: 'type' },
  ])('completes a native-other draft origin ($method, top=$top)', async ({ top, method }) => {
    const user = userEvent.setup();
    const config = {
      ...(top !== undefined && { maxOutputTokens: top }),
      generationConfig: { maxOutputTokens: 64 },
    };
    render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
    const model = screen.getByLabelText(/Model ID/);
    if (method === 'type') {
      await user.clear(model);
      await user.type(model, 'vertex:chat-bison');
    } else {
      await replaceText(user, model, 'vertex:chat-bison');
    }
    await user.tab();
    expect(savedTarget()).toEqual({
      id: 'vertex:chat-bison',
      config: { ...config, maxOutputTokens: top === undefined ? 64 : top },
    });
    expect(getVertexTokenLimit(savedTarget())).toBe(top === undefined ? 64 : top);
  });

  it('keeps the completed PaLM draft origin cap on a reverse native transition', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:chat-bison',
          config: { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64 } },
        }}
      />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), 'google:gemini-3.8-flash');
    await user.tab();
    expect(savedTarget().config).toEqual({
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 128 },
    });
  });

  it.each([
    { same: false, method: 'paste' },
    { same: false, method: 'type' },
    { same: true, method: 'paste' },
    { same: true, method: 'type' },
  ])('retains the plain Responses draft origin (same=$same, $method)', async ({ same, method }) => {
    const user = userEvent.setup();
    const id = 'vertex:responses:gpt-6-luna';
    const config = same
      ? { maxOutputTokens: 128, generationConfig: { maxOutputTokens: 64 } }
      : { max_tokens: 64 };
    render(<Editor foundation initial={{ id, config }} />);
    const model = screen.getByLabelText(/Model ID/);
    const destination = same ? id : 'vertex:claude-sonnet-5-5';
    if (method === 'type') {
      await user.clear(model);
      await user.type(model, destination);
    } else {
      await replaceText(user, model, destination);
    }
    await user.tab();
    expect(savedTarget()).toEqual({ id: destination, config });
    expect(getVertexTokenLimit(savedTarget())).toBe(same ? undefined : 64);
  });

  it('commits a shorter ordinary draft origin when bare Chat is chosen', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        foundation
        initial={{
          id: 'openai:chat:gpt-4.1',
          config: { max_tokens: 48, max_completion_tokens: 64 },
        }}
      />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat');
    await user.tab();
    expect(savedTarget()).toEqual({ id: 'openai:chat', config: { max_completion_tokens: 48 } });
  });

  it.each(['vertex:chat:', 'vertex:chat:g'])(
    'retains native layers after blurring the equivalent prefix %s',
    async (prefix) => {
      const user = userEvent.setup();
      const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 } };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      const destination = 'vertex:chat:gemini-3.8-flash';
      await user.clear(model);
      await user.type(model, prefix);
      await user.tab();
      await user.click(model);
      await user.keyboard(`{End}${destination.slice(prefix.length)}`);
      await user.tab();
      expect(savedTarget()).toEqual({ id: destination, config });
      expect(
        getVertexTokenLimit({
          ...savedTarget(),
          config: { ...config, generationConfig: { stopSequences: ['end'] } },
        }),
      ).toBeUndefined();
    },
  );

  it('retains a Google fallback across blur in a Vertex model-name prefix', async () => {
    const user = userEvent.setup();
    const config = {
      maxOutputTokens: 128,
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
      seed: 7,
    };
    render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'vertex:g');
    await user.tab();
    await user.click(model);
    await user.keyboard('{End}emini-4-argon');
    await user.tab();
    expect(savedTarget()).toEqual({ id: 'vertex:gemini-4-argon', config });
    expect(getVertexTokenLimit(savedTarget())).toBe(64);
  });

  it.each([128, undefined])(
    'retains Google fallback %s across blur at an incomplete Vertex namespace',
    async (top) => {
      const user = userEvent.setup();
      const config = {
        ...(top !== undefined && { maxOutputTokens: top }),
        generationConfig: { maxOutputTokens: 64, topP: 0.8 },
        seed: 7,
      };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      await user.clear(model);
      await user.type(model, 'vertex:');
      await user.tab();
      await user.click(model);
      await user.keyboard('{End}gemini-4-argon');
      await user.tab();
      expect(savedTarget()).toEqual({ id: 'vertex:gemini-4-argon', config });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
      expect(
        getVertexTokenLimit({
          ...savedTarget(),
          config: { ...savedTarget().config, generationConfig: { stopSequences: ['end'] } },
        }),
      ).toBe(top);
    },
  );

  it.each([
    { top: 128, method: 'paste' },
    { top: 128, method: 'type' },
    { top: undefined, method: 'paste' },
    { top: undefined, method: 'type' },
  ])(
    'preserves Google fallback $top through a $method native Vertex draft',
    async ({ top, method }) => {
      const user = userEvent.setup();
      const config = {
        ...(top !== undefined && { maxOutputTokens: top }),
        generationConfig: { maxOutputTokens: 64, topP: 0.8 },
        seed: 7,
      };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'vertex:gemini-4-argon');
      } else {
        await user.clear(model);
        await user.type(model, 'vertex:gemini-4-argon');
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id: 'vertex:gemini-4-argon', config });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
      expect(
        getVertexTokenLimit({
          ...savedTarget(),
          config: { ...savedTarget().config, generationConfig: { stopSequences: ['end'] } },
        }),
      ).toBe(top);
    },
  );

  it('commits a completed Foundation native-other draft on blur', async () => {
    const user = userEvent.setup();
    const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 };
    render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'vertex:chat-bison');
    expect(savedTarget()).toEqual({
      id: 'vertex:chat-bison',
      config,
    });
    await user.tab();
    expect(savedTarget()).toEqual({
      id: 'vertex:chat-bison',
      config: { ...config, maxOutputTokens: 64 },
    });
    expect(getVertexTokenLimit(savedTarget())).toBe(64);
  });

  it.each(['paste', 'type'])(
    'does not create a native fallback while replacing a Gemini ID by %s',
    async (method) => {
      const user = userEvent.setup();
      const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'vertex:chat:gemini-4-argon');
      } else {
        await user.clear(model);
        await user.type(model, 'vertex:chat:gemini-4-argon');
      }
      await user.tab();
      expect(savedTarget()).toEqual({ id: 'vertex:chat:gemini-4-argon', config });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
      // Prompt generationConfig replaces the provider layer; no fallback was configured.
      expect(
        getVertexTokenLimit({
          ...savedTarget(),
          config: { ...savedTarget().config, generationConfig: { stopSequences: ['end'] } },
        }),
      ).toBeUndefined();
    },
  );

  it.each([
    { destination: 'vertex:chat-bison', method: 'paste' },
    { destination: 'vertex:chat-bison', method: 'type' },
    { destination: 'vertex:custom-text-model', method: 'type' },
  ])(
    'commits a missing native cap for $destination only on blur after $method',
    async ({ destination, method }) => {
      const user = userEvent.setup();
      const config = { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, destination);
      }
      expect(savedTarget()).toEqual({ id: destination, config });
      await user.tab();
      expect(savedTarget()).toEqual({
        id: destination,
        config: { ...config, maxOutputTokens: 64 },
      });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    { legacy: false, method: 'paste' },
    { legacy: true, method: 'paste' },
    { legacy: false, method: 'type' },
    { legacy: true, method: 'type' },
  ])(
    'preserves a prompt fallback during a same-Google $method ID edit (legacy=$legacy)',
    async ({ legacy, method }) => {
      const user = userEvent.setup();
      const config = {
        maxOutputTokens: 128,
        generationConfig: { maxOutputTokens: 64, topP: 0.8 },
        seed: 7,
      };
      render(
        <Editor
          foundation
          initial={{
            id: 'google:gemini-3.8-flash',
            config: { ...config, ...(legacy && { max_tokens: 32 }) },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'google:gemini-4-argon');
      } else {
        await user.clear(model);
        await user.type(model, 'google:gemini-4-argon');
      }
      expect(savedTarget()).toEqual({ id: 'google:gemini-4-argon', config });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    { top: 64, nested: 64 },
    { top: null, nested: 64 },
    { top: 128, nested: null },
  ])(
    'preserves native fallback $top behind selected nested $nested while typing',
    async ({ top, nested }) => {
      const user = userEvent.setup();
      const config = {
        maxOutputTokens: top,
        generationConfig: { maxOutputTokens: nested, topP: 0.8 },
        seed: 7,
      };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      await user.clear(model);
      await user.type(model, 'google:gemini-4-argon');
      expect(savedTarget().config).toEqual(config);
      expect(getVertexTokenLimit(savedTarget())).toBe(nested);
    },
  );

  it('preserves a native fallback behind an empty overriding layer while typing', async () => {
    const user = userEvent.setup();
    const config = {
      maxOutputTokens: 128,
      passthrough: { generationConfig: { temperature: 0.4 }, seed: 7 },
    };
    render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
    expect(getVertexTokenLimit(savedTarget())).toBeUndefined();
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'google:gemini-4-argon');
    expect(savedTarget().config).toEqual(config);
    expect(getVertexTokenLimit(savedTarget())).toBeUndefined();
  });

  it.each(['paste', 'type'])(
    'clears a retained native fallback after an onward OpenAI %s edit',
    async (method) => {
      const user = userEvent.setup();
      const generationConfig = { maxOutputTokens: 64, topP: 0.8 };
      render(
        <Editor
          foundation
          initial={{
            id: 'google:gemini-3.8-flash',
            config: { maxOutputTokens: 128, generationConfig, seed: 7 },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'openai:chat:gpt-6-luna');
      } else {
        await user.clear(model);
        await user.type(model, 'openai:chat:gpt-6-luna');
      }
      expect(savedTarget().config).toEqual({
        ...(method === 'type' && { maxOutputTokens: 128 }),
        generationConfig,
        max_completion_tokens: 64,
        seed: 7,
      });
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await user.clear(screen.getByLabelText('Max Tokens'));
      await user.tab();
      expect(savedTarget().config).toEqual({ generationConfig, seed: 7 });
      await replaceText(user, model, 'google:gemini-4-argon');
      expect(savedTarget().config).toEqual({ generationConfig, seed: 7 });
      // Normal external clears retain nested native settings, as before.
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    { value: 128, method: 'paste' },
    { value: 128, method: 'type' },
    { value: null, method: 'paste' },
    { value: null, method: 'type' },
  ])(
    'keeps the plain Foundation native cap $value supported through a $method ID change',
    async ({ value, method }) => {
      const user = userEvent.setup();
      const config = { maxOutputTokens: value, temperature: 0.25, seed: 7 };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      const destination = 'vertex:gemini-3.8-flash';
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, destination);
      }
      expect(savedTarget()).toEqual({ id: destination, config });
    },
  );

  it.each([
    { source: 'openai:chat:gpt-4.1', value: 128, method: 'paste' },
    { source: 'openai:chat:gpt-4.1', value: 128, method: 'type' },
    { source: 'anthropic:messages:claude-sonnet-5-5', value: 128, method: 'paste' },
    { source: 'anthropic:messages:claude-sonnet-5-5', value: 128, method: 'type' },
    { source: 'openai:chat:gpt-4.1', value: null, method: 'paste' },
    { source: 'openai:chat:gpt-4.1', value: null, method: 'type' },
  ])(
    'preserves configured native $value from uncapped $source by $method',
    async ({ source, value, method }) => {
      const user = userEvent.setup();
      const config = { maxOutputTokens: value, temperature: 0.25, seed: 7 };
      render(<Editor foundation initial={{ id: source, config }} />);
      const model = screen.getByLabelText(/Model ID/);
      const destination = 'google:gemini-3.8-flash';
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, destination);
      }
      expect(savedTarget()).toEqual({ id: destination, config });
    },
  );

  it.each([
    { destination: 'google:gemini-3.8-flash', value: 64 },
    { destination: 'vertex:gemini-3.8-flash', value: 64 },
    { destination: 'google:gemini-3.8-flash', value: null },
    { destination: 'vertex:gemini-3.8-flash', value: null },
  ])(
    'writes active $value into the owning native layer of $destination',
    async ({ destination, value }) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-4.1',
            config: {
              max_tokens: value,
              maxOutputTokens: 128,
              generationConfig: { maxOutputTokens: 32, topP: 0.8 },
              seed: 7,
            },
          }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), destination);
      expect(savedTarget().config).toEqual({
        maxOutputTokens: 128,
        generationConfig: { maxOutputTokens: value, topP: 0.8 },
        seed: 7,
      });
      expect(getVertexTokenLimit(savedTarget())).toBe(value);
    },
  );

  it.each([
    { value: 32, method: 'paste' },
    { value: 32, method: 'type' },
    { value: null, method: 'paste' },
    { value: null, method: 'type' },
  ])(
    'keeps layered Google native precedence $value through a $method Vertex change',
    async ({ value, method }) => {
      const user = userEvent.setup();
      const generationConfig = { maxOutputTokens: value, topP: 0.8 };
      const config = { maxOutputTokens: 128, generationConfig, seed: 7 };
      render(<Editor foundation initial={{ id: 'google:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'vertex:gemini-3.8-flash');
      } else {
        await user.clear(model);
        await user.type(model, 'vertex:gemini-3.8-flash');
      }
      expect(savedTarget().config).toEqual(config);
      expect(getVertexTokenLimit(savedTarget())).toBe(value);
    },
  );

  it('carries the plain Foundation visible Google cap to Claude without changing wrapped policy', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        foundation
        initial={{
          id: 'google:gemini-3.8-flash',
          config: { maxOutputTokens: 128, max_tokens: 48, seed: 7 },
        }}
      />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), 'vertex:claude-sonnet-4-5-latest');
    expect(savedTarget().config).toEqual({ max_tokens: 128, seed: 7 });
  });

  it.each([
    { destination: 'openai:chat:gpt-6-luna', method: 'paste', key: 'max_completion_tokens' },
    { destination: 'openai:chat:gpt-6-luna', method: 'type', key: 'max_completion_tokens' },
    { destination: 'openai:responses:gpt-6-luna', method: 'paste', key: 'max_output_tokens' },
    { destination: 'openai:responses:gpt-6-luna', method: 'type', key: 'max_output_tokens' },
  ])(
    'transfers the visible saved Google cap to $destination by $method',
    async ({ destination, method, key }) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'google:gemini-3.8-flash',
            config: { maxOutputTokens: 128, max_tokens: 32, temperature: 0.25 },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, destination);
      }
      expect(savedTarget().config).toEqual({ [key]: 128, temperature: 0.25 });
    },
  );

  it.each([
    { id: 'google:gemini-3.8-flash', generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
    {
      id: 'google:interactions:gemini-4-hydrogen',
      generationConfig: { max_output_tokens: 64, top_p: 0.8 },
    },
    { id: 'google:live:gemini-3.8-live', generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
  ])(
    'uses the effective nested $id cap when leaving the Foundation editor',
    async ({ id, generationConfig }) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{ id, config: { maxOutputTokens: 16, max_tokens: 32, generationConfig } }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-6-luna');
      expect(savedTarget().config).toEqual({ generationConfig, max_completion_tokens: 64 });
    },
  );

  it.each(['paste', 'type'])(
    'preserves explicit Google null when switching to OpenAI by %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'google:gemini-3.8-flash',
            config: { maxOutputTokens: null, max_tokens: 32, seed: 7 },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'openai:chat:gpt-6-luna');
      } else {
        await user.clear(model);
        await user.type(model, 'openai:chat:gpt-6-luna');
      }
      expect(savedTarget().config).toEqual({ max_completion_tokens: null, seed: 7 });
    },
  );

  it('keeps unknown Google IDs on the existing Foundation fallback', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        foundation
        initial={{
          id: 'google:embedding:text-embedding-004',
          config: { max_tokens: 32, maxOutputTokens: 64 },
        }}
      />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-6-luna');
    expect(savedTarget().config).toEqual({ max_completion_tokens: 32, maxOutputTokens: 64 });
  });

  it.each([
    { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', method: 'paste' },
    { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', method: 'type' },
    { destination: 'chat-bison', method: 'paste' },
    { destination: 'chat-bison', method: 'type' },
  ])(
    'writes a supported native cap when switching to $destination by $method',
    async ({ destination, method }) => {
      const user = userEvent.setup();
      const config =
        destination === 'chat-bison'
          ? { generationConfig: { maxOutputTokens: 64, topP: 0.8 } }
          : { passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 }, seed: 7 } };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, `vertex:${destination}`);
      } else {
        await user.clear(model);
        await user.type(model, `vertex:${destination}`);
      }
      await user.tab();
      expect(savedTarget().config).toEqual({ ...config, maxOutputTokens: 64 });
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    {
      id: 'vertex:interactions:gemini-omni-flash-preview',
      generationConfig: { max_output_tokens: 64, top_p: 0.8 },
    },
    {
      id: 'vertex:meta/llama-4-maverick-17b-128e-instruct-maas',
      generationConfig: { maxOutputTokens: 64, topP: 0.8 },
    },
  ])('writes the PaLM native cap from a nested $id source', async ({ id, generationConfig }) => {
    const user = userEvent.setup();
    const config = { generationConfig, temperature: 0.25 };
    render(<Editor initial={{ id, config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'vertex:chat-bison');
    await user.tab();
    expect(savedTarget().config).toEqual({ ...config, maxOutputTokens: 64 });
  });

  it.each([
    { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', cap: 32 },
    { destination: 'meta/llama-4-maverick-17b-128e-instruct-maas', cap: null },
    { destination: 'chat-bison', cap: 32 },
    { destination: 'chat-bison', cap: null },
  ])('preserves configured native $destination cap $cap', async ({ destination, cap }) => {
    const user = userEvent.setup();
    const config = {
      maxOutputTokens: cap,
      passthrough: { generationConfig: { maxOutputTokens: 64, topP: 0.8 } },
    };
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), `vertex:${destination}`);
    expect(savedTarget().config).toEqual(config);
    expect(getVertexTokenLimit(savedTarget())).toBe(cap);
  });

  it.each(['meta/llama-4-maverick-17b-128e-instruct-maas', 'chat-bison'])(
    'keeps the existing Claude-origin legacy cap shape when switching to %s',
    async (destination) => {
      const user = userEvent.setup();
      const config = { max_tokens: 64, temperature: 0.25 };
      render(<Editor initial={{ id: 'vertex:claude-sonnet-4-5-latest', config }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), `vertex:${destination}`);
      expect(savedTarget().config).toEqual(config);
    },
  );

  it.each(['paste', 'type', 'type with blur'])(
    'carries an edited nested Gemini cap to an uncapped native Claude model by %s',
    async (method) => {
      const user = userEvent.setup();
      const siblings = {
        projectId: 'fixture-project',
        generationConfig: { maxOutputTokens: 32, topP: 0.8 },
      };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config: siblings }} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await replaceText(user, screen.getByLabelText('Max Tokens'), '64');
      const model = screen.getByLabelText(/Model ID/);
      const destination = 'vertex:claude-sonnet-4-5-latest';
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, 'vertex:c');
        if (method === 'type with blur') {
          await user.tab();
        }
        await user.type(model, 'laude-sonnet-4-5-latest');
      }
      await user.tab();
      expect(savedTarget().config).toEqual({
        projectId: 'fixture-project',
        generationConfig: { maxOutputTokens: 64, topP: 0.8 },
        max_tokens: 64,
      });
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(64);
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config).toEqual({
        region: 'global',
        projectId: 'fixture-project',
        max_output_tokens: 64,
        store: false,
      });
    },
  );

  it.each([
    { destination: 'raw', method: 'paste' },
    { destination: 'raw', method: 'type' },
    { destination: 'top', method: 'paste' },
    { destination: 'top', method: 'type' },
    { destination: 'null', method: 'paste' },
    { destination: 'null', method: 'type' },
  ])(
    'preserves a configured native $destination cap when switching families by $method',
    async ({ destination, method }) => {
      const user = userEvent.setup();
      const config = {
        generationConfig: { maxOutputTokens: 56, topP: 0.8 },
        ...(destination === 'top'
          ? { maxOutputTokens: 34 }
          : { max_tokens: destination === 'null' ? null : 48 }),
      };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'paste') {
        await replaceText(user, model, 'vertex:claude-sonnet-4-5-latest');
      } else {
        await user.clear(model);
        await user.type(model, 'vertex:claude-sonnet-4-5-latest');
      }
      await user.tab();
      expect(savedTarget().config).toEqual(config);
      expect(getVertexTokenLimit(savedTarget())).toBe(
        destination === 'null' ? null : destination === 'top' ? 34 : 48,
      );
    },
  );

  it.each([undefined, null])(
    'leaves an uncapped native family transition unchanged for %s',
    async (value) => {
      const user = userEvent.setup();
      const config = {
        generationConfig: {
          temperature: 0.4,
          ...(value === null ? { maxOutputTokens: null } : {}),
        },
      };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), 'vertex:claude-sonnet-4-5-latest');
      expect(savedTarget().config).toEqual(config);
    },
  );

  it.each([
    { value: null, method: 'paste' },
    { value: null, method: 'type' },
    { value: undefined, method: 'paste' },
    { value: undefined, method: 'type' },
    { value: 64, method: 'paste' },
    { value: 64, method: 'type' },
  ])(
    'preserves the normal $value cap while replacing a model ID by $method',
    async ({ value, method }) => {
      const user = userEvent.setup();
      const siblings = { temperature: 0.25, seed: 7 };
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-6-luna',
            config: { ...siblings, max_completion_tokens: value, max_tokens: 32 },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, 'openai:chat:gpt-6-sol');
      } else {
        await replaceText(user, model, 'openai:chat:gpt-6-sol');
      }
      await user.tab();
      expect(savedTarget().config).toEqual({
        ...siblings,
        max_completion_tokens: value === undefined ? 32 : value,
      });
    },
  );

  it('preserves a configured cap when typing from an unknown source with a null legacy field', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        foundation
        initial={{
          id: 'openai:openai/gpt-5',
          config: { max_tokens: null, max_completion_tokens: 64, seed: 7 },
        }}
      />,
    );
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'openai:chat:gpt-5');
    expect(savedTarget().config).toEqual({ max_completion_tokens: 64, seed: 7 });
  });

  it('clears all top-level aliases from a normal unknown OpenAI field without changing raw overrides', async () => {
    const user = userEvent.setup();
    const siblings = {
      temperature: 0.25,
      generationConfig: { maxOutputTokens: 40, topP: 0.8 },
      passthrough: { max_tokens: 24, max_completion_tokens: 48, seed: 7 },
    };
    render(
      <Editor
        foundation
        initial={{
          id: 'openai:openai/gpt-5',
          config: {
            ...siblings,
            max_tokens: 80,
            max_completion_tokens: 80,
            max_output_tokens: 32,
            maxOutputTokens: 64,
          },
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    await user.clear(screen.getByLabelText('Max Tokens'));
    expect(savedTarget().config).toEqual(siblings);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-5');
    expect(savedTarget().config).toEqual(siblings);
  });

  it.each([
    { generationConfig: { maxOutputTokens: 64, temperature: 0.4 } },
    { passthrough: { generationConfig: { maxOutputTokens: 64, temperature: 0.4 }, seed: 7 } },
    { passthrough: { generation_config: { max_output_tokens: 64, temperature: 0.4 }, seed: 7 } },
  ])(
    'preserves nested native settings when a standalone Foundation cap is cleared: %j',
    async (config) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{
            id: 'openai:chat:gpt-6-luna',
            config: { ...config, max_completion_tokens: 80 },
          }}
        />,
      );
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await user.clear(screen.getByLabelText('Max Tokens'));
      expect(savedTarget().config).toEqual(config);
    },
  );

  it.each([
    { imported: false, method: 'paste' },
    { imported: false, method: 'type' },
    { imported: true, method: 'paste' },
    { imported: true, method: 'type' },
  ])(
    'preserves canonical caps across an unclassified OpenAI ID (imported=$imported, $method)',
    async ({ imported, method }) => {
      const user = userEvent.setup();
      const known = 'openai:chat:gpt-5';
      const unknown = 'openai:openai/gpt-5';
      const config = { max_completion_tokens: 64, temperature: 0.25, seed: 7 };
      const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
      render(<Editor foundation initial={{ id: imported ? unknown : known, config, env }} />);
      const model = screen.getByLabelText(/Model ID/);
      const destination = imported ? known : unknown;
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, destination);
      } else {
        await replaceText(user, model, destination);
      }
      await user.tab();
      expect(savedTarget()).toEqual({
        id: destination,
        env,
        config: imported ? config : { ...config, max_tokens: 64 },
      });
      if (!imported) {
        await replaceText(user, model, known);
        expect(savedTarget()).toEqual({ id: known, env, config });
      }
    },
  );

  it('preserves a configured destination cap when an unknown OpenAI source has an explicit null', async () => {
    const user = userEvent.setup();
    const config = { max_tokens: null, max_completion_tokens: 64, temperature: 0.25 };
    render(<Editor foundation initial={{ id: 'openai:openai/gpt-5', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-5');
    expect(savedTarget().config).toEqual(config);
  });

  it.each(['azure', 'azureopenai'])(
    'retains existing %s Chat fallback migration semantics',
    async (family) => {
      const user = userEvent.setup();
      render(
        <Editor
          foundation
          initial={{ id: `${family}:chat:gpt-5`, config: { max_completion_tokens: 32 } }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), `${family}:chat:gpt-6-luna`);
      expect(savedTarget().config).toEqual({});
    },
  );

  it.each([
    { source: 'undefined', method: 'paste' },
    { source: 'null', method: 'paste' },
    { source: 'undefined', method: 'type' },
    { source: 'undefined', method: 'remount' },
    { source: 'defined', method: 'paste' },
    { source: 'nested clear', method: 'paste' },
    { source: 'top-level clear', method: 'paste' },
  ])(
    'preserves destination settings on a $source native return by $method',
    async ({ source, method }) => {
      const user = userEvent.setup();
      const siblings = { temperature: 0.2, passthrough: { seed: 7 } };
      const nested = { maxOutputTokens: 64, topP: 0.8 };
      const initial = {
        id: source === 'top-level clear' ? 'vertex:gemini-3.8-flash' : 'vertex:claude-sonnet-5-5',
        config: {
          ...siblings,
          generationConfig: source === 'top-level clear' ? { topP: 0.8 } : nested,
          ...(source === 'null' ? { max_tokens: null, max_output_tokens: null } : {}),
          ...(source === 'defined' ? { max_tokens: 80 } : {}),
          ...(source === 'top-level clear' ? { maxOutputTokens: 64 } : {}),
        },
      };
      const editor = render(<Editor initial={initial} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:responses:gpt-6-luna');
      if (source.endsWith('clear')) {
        await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
        const cap = screen.getByLabelText('Max Output Tokens');
        if (source === 'nested clear') {
          await replaceText(user, cap, '80');
        }
        await user.clear(cap);
      }
      const externalConfig = savedTarget().config;
      if (method === 'remount') {
        const retained = savedTarget();
        editor.unmount();
        render(<Editor initial={retained} />);
      }
      const model = screen.getByLabelText(/Model ID/);
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, 'vertex:gemini-3.8-flash');
      } else {
        await replaceText(user, model, 'vertex:gemini-3.8-flash');
      }
      await user.tab();
      expect(savedTarget().config).toEqual(
        source === 'defined'
          ? { ...externalConfig, generationConfig: { ...nested, maxOutputTokens: 80 } }
          : externalConfig,
      );
      expect(getVertexTokenLimit(savedTarget())).toBe(
        source === 'top-level clear' ? undefined : source === 'defined' ? 80 : 64,
      );
    },
  );

  it.each([
    'bedrock:responses:openai.gpt-6-luna',
    'bedrock:openai.gpt-6-luna',
    'bedrock:completion:openai.gpt-6-luna',
    'bedrock:converse:openai.gpt-6-luna',
  ])('preserves an unclassified destination output cap when switching to %s', async (id) => {
    const user = userEvent.setup();
    const config = {
      max_tokens: 64,
      max_output_tokens: 128,
      region: 'us-east-1',
      temperature: 0.25,
    };
    render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), id);
    expect(savedTarget()).toEqual({ id, config });
  });

  it.each([
    'bedrock:responses:openai.gpt-6-luna',
    'bedrock:openai.gpt-6-luna',
    'bedrock:completion:openai.gpt-6-luna',
    'bedrock:converse:openai.gpt-6-luna',
  ])('preserves a shared source/output alias for the unclassified destination %s', (id) => {
    const source = {
      id: 'openai:responses:gpt-6-luna',
      config: { max_output_tokens: 64, max_completion_tokens: 32, passthrough: { seed: 7 } },
    };
    const original = structuredClone(source);
    expect(transferVertexTokenLimit(source, id, 64)).toEqual({ ...source.config, max_tokens: 64 });
    expect(source).toEqual(original);
  });

  it.each([
    { name: 'bare default', id: 'openai:chat', config: {}, key: 'max_completion_tokens' },
    { name: 'empty suffix', id: 'openai:chat:', config: {}, key: 'max_completion_tokens' },
    {
      name: 'blank configured model',
      id: 'openai:chat',
      config: { model: '   ' },
      key: 'max_completion_tokens',
    },
    {
      name: 'invalid configured model',
      id: 'openai:chat',
      config: { model: {} },
      key: 'max_completion_tokens',
    },
    {
      name: 'configured GPT-5',
      id: 'openai:chat',
      config: { model: 'gpt-5' },
      key: 'max_completion_tokens',
    },
    { name: 'explicit GPT-5', id: 'openai:chat:gpt-5', config: {}, key: 'max_completion_tokens' },
    { name: 'shorthand GPT-5', id: 'openai:gpt-5', config: {}, key: 'max_completion_tokens' },
    { name: 'shorthand o1', id: 'openai:o1', config: {}, key: 'max_completion_tokens' },
    { name: 'explicit o1', id: 'openai:chat:o1', config: {}, key: 'max_completion_tokens' },
    {
      name: 'fine-tuned reasoning model',
      id: 'openai:chat:ft:gpt-5:fixture',
      config: {},
      key: 'max_completion_tokens',
    },
    {
      name: 'configured ordinary model',
      id: 'openai:chat',
      config: { model: 'gpt-4.1' },
      key: 'max_tokens',
    },
    {
      name: 'explicit model before config',
      id: 'openai:chat:gpt-4.1',
      config: { model: 'gpt-6-sol' },
      key: 'max_tokens',
    },
    {
      name: 'passthrough reasoning model',
      id: 'openai:chat:gpt-4.1',
      config: { passthrough: { model: 'gpt-5', seed: 7 } },
      key: 'max_completion_tokens',
    },
    {
      name: 'passthrough ordinary model',
      id: 'openai:chat:gpt-6-luna',
      config: { passthrough: { model: 'gpt-4.1', seed: 7 } },
      key: 'max_tokens',
    },
    {
      name: 'invalid passthrough model',
      id: 'openai:chat',
      config: { passthrough: { model: {}, seed: 7 } },
      key: 'max_completion_tokens',
    },
  ])(
    'reopens the normal OpenAI cap for $name after leaving the Vertex editor',
    async ({ id, config, key }) => {
      const user = userEvent.setup();
      const env = { OPENAI_API_BASE_URL: 'https://compat.example/v1' };
      render(<Editor foundation initial={{ id, env, config: { ...config, [key]: 64 } }} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      await replaceText(user, cap, '80');
      expect(savedTarget()).toEqual({ id, env, config: { ...config, [key]: 80 } });
      await user.clear(cap);
      expect(savedTarget()).toEqual({ id, env, config });
    },
  );

  it.each(['openai:chat', 'openai:chat:gpt-5'])(
    'edits and clears the legacy normal-field fallback when reopening %s',
    async (id) => {
      const user = userEvent.setup();
      render(<Editor foundation initial={{ id, config: { max_tokens: 64, temperature: 0.2 } }} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      await replaceText(user, cap, '80');
      expect(savedTarget().config).toEqual({ max_completion_tokens: 80, temperature: 0.2 });
      await user.clear(cap);
      expect(savedTarget().config).toEqual({ temperature: 0.2 });
    },
  );

  it.each([
    { external: 'openai:chat:gpt-6-luna', destination: 'google:gemini-3.8-flash', remount: false },
    { external: 'openai:chat:gpt-6-luna', destination: 'vertex:gemini-3.8-flash', remount: true },
    {
      external: 'openai:responses:gpt-6-luna',
      destination: 'google:gemini-3.8-flash',
      remount: false,
    },
    { external: 'azure:chat:gpt-5', destination: 'google:gemini-3.8-flash', remount: true },
  ])(
    'keeps the cleared top-level Gemini cap unset after $external (remount=$remount)',
    async ({ external, destination, remount }) => {
      const user = userEvent.setup();
      const siblings = {
        temperature: 0.2,
        generationConfig: { temperature: 0.4 },
        passthrough: { seed: 7 },
      };
      const editor = render(
        <Editor
          initial={{ id: 'vertex:gemini-3.8-flash', config: { ...siblings, maxOutputTokens: 64 } }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), external);
      if (remount) {
        const retained = savedTarget();
        editor.unmount();
        render(<Editor initial={retained} />);
      }
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await user.clear(
        screen.getByLabelText(
          external.includes(':responses:') ? 'Max Output Tokens' : 'Max Tokens',
        ),
      );
      expect(savedTarget().config).toEqual(siblings);
      await replaceText(user, screen.getByLabelText(/Model ID/), destination);
      expect(getVertexTokenLimit(savedTarget())).toBeUndefined();
      expect(savedTarget().config).toEqual(siblings);
    },
  );

  it.each([
    { generationConfig: { maxOutputTokens: 64, temperature: 0.4 } },
    { passthrough: { generationConfig: { maxOutputTokens: 64, temperature: 0.4 }, seed: 7 } },
    { passthrough: { generation_config: { max_output_tokens: 64, temperature: 0.4 }, seed: 7 } },
  ])(
    'preserves existing nested Gemini settings when clearing an external cap: %j',
    async (config) => {
      const user = userEvent.setup();
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-6-luna');
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await user.clear(screen.getByLabelText('Max Tokens'));
      expect(savedTarget().config).toEqual(config);
      await replaceText(user, screen.getByLabelText(/Model ID/), 'google:gemini-3.8-flash');
      expect(savedTarget().config).toEqual(config);
      expect(getVertexTokenLimit(savedTarget())).toBe(64);
    },
  );

  it.each([
    'openai:chat:gpt-6-luna',
    'azure:chat:gpt-6-luna',
    'azureopenai:chat:gpt-6-luna',
    'azure:chat:gpt-6.2-astra',
  ])('writes a normal completion cap when editing the native raw fallback for %s', async (id) => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:claude-sonnet-5-5',
          config: { passthrough: { max_tokens: 32, seed: 7 } },
        }}
      />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), id);
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(32);
    await replaceText(user, cap, '72');
    expect(savedTarget().config).toEqual({
      max_completion_tokens: 72,
      passthrough: { max_tokens: 32, seed: 7 },
    });
    expect(cap).toHaveValue(72);
  });

  it.each(['openai', 'azure', 'azureopenai'])(
    'clears an imported dormant cap after editing an uncapped %s target',
    async (family) => {
      const user = userEvent.setup();
      const { unmount } = render(
        <Editor
          initial={{ id: 'vertex:claude-sonnet-5-5', config: { max_completion_tokens: 32 } }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), `${family}:chat:gpt-4.1`);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(null);
      await replaceText(user, cap, '64');
      const retained = savedTarget();
      unmount();
      render(<Editor initial={retained} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await user.clear(screen.getByLabelText('Max Tokens'));
      await replaceText(user, screen.getByLabelText(/Model ID/), `${family}:chat:gpt-6-luna`);
      expect(savedTarget().config).toEqual({});
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(null);
    },
  );

  it('clears an imported dormant Responses cap after editing and remounting GPT-6 Chat', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <Editor initial={{ id: 'vertex:claude-sonnet-5-5', config: { max_output_tokens: 32 } }} />,
    );
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-6-luna');
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    await replaceText(user, screen.getByLabelText('Max Tokens'), '64');
    const retained = savedTarget();
    unmount();
    render(<Editor initial={retained} />);
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    await user.clear(screen.getByLabelText('Max Tokens'));
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:responses:gpt-6-luna');
    expect(savedTarget().config).toEqual({});
    expect(screen.getByLabelText('Max Output Tokens')).toHaveValue(null);
  });

  it('retains destination aliases when an uncapped source has not been edited or cleared', () => {
    const source = {
      id: 'vertex:claude-sonnet-5-5',
      config: { max_completion_tokens: 32, max_output_tokens: 48, passthrough: { seed: 7 } },
    };
    expect(transferVertexTokenLimit(source, 'openai:chat:gpt-6-luna', undefined)).toBe(
      source.config,
    );
  });

  it.each([
    { family: 'azure', clear: false },
    { family: 'azureopenai', clear: false },
    { family: 'azure', clear: true },
    { family: 'azureopenai', clear: true },
  ])(
    'removes the stale completion cap before editing $family GPT-5 (clear=$clear)',
    async ({ family, clear }) => {
      const user = userEvent.setup();
      const { unmount } = render(
        <Editor initial={{ id: 'vertex:claude-sonnet-5-5', config: { max_tokens: 64 } }} />,
      );
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, `${family}:chat:gpt-6-luna`);
      await replaceText(user, model, `${family}:chat:gpt-5`);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      if (clear) {
        await user.clear(cap);
      } else {
        await replaceText(user, cap, '80');
      }
      const saved = savedTarget();
      expect(saved.config).toEqual(clear ? {} : { max_tokens: 80 });
      unmount();
      render(<Editor initial={saved} />);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(clear ? null : 80);
    },
  );

  it.each(['openai', 'azure'])(
    'keeps a cleared cap unset through a %s reasoning/ordinary round trip',
    async (family) => {
      const user = userEvent.setup();
      render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config: { max_tokens: 64 } }} />);
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, `${family}:chat:gpt-6-luna`);
      await replaceText(user, model, 'openai:responses:gpt-6-luna');
      await replaceText(user, model, `${family}:chat:gpt-4.1`);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      await user.clear(cap);
      await replaceText(user, model, `${family}:chat:gpt-6-luna`);
      expect(savedTarget().config).toEqual({});
      expect(cap).toHaveValue(null);
    },
  );

  it.each([
    ['azure:chat:gpt-5', 'max_tokens'],
    ['azure:chat:gpt-6-luna', 'max_completion_tokens'],
    ['openai:responses:gpt-6-luna', 'max_output_tokens'],
  ])('transfers only the normal cap to %s while retaining explicit overrides', (id, key) => {
    const siblings = {
      temperature: 0.2,
      generationConfig: { maxOutputTokens: 40, seed: 7 },
      passthrough: {
        max_tokens: 80,
        max_completion_tokens: 96,
        max_output_tokens: 112,
        user: 'fixture',
      },
    };
    const source = {
      id: 'vertex:claude-sonnet-5-5',
      env: { OPENAI_API_BASE_URL: 'https://example.test/v1' },
      config: { ...siblings, max_tokens: 64, max_completion_tokens: 32, max_output_tokens: 16 },
    };
    const original = structuredClone(source);
    expect(transferVertexTokenLimit(source, id, 64)).toEqual({ ...siblings, [key]: 64 });
    expect(source).toEqual(original);
  });

  it('preserves Google OAuth identity and maps the token limit in both directions', async () => {
    const user = userEvent.setup();
    const shared = {
      projectId: 'preview-project',
      credentials: 'file://fixture.json',
      keyFilename: '/fixture-key.json',
      googleAuthOptions: { quotaProjectId: 'quota-project' },
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    };
    render(
      <Editor
        initial={{
          id: 'vertex:claude-sonnet-5-5',
          config: {
            ...shared,
            googleAuthOptions: { ...shared.googleAuthOptions, apiKey: 'fixture' },
            apiBaseUrl: 'https://example.com/v1',
            tools: [{ type: 'web_search' }],
            max_tokens: 48,
            region: 'us-central1',
          },
        }}
      />,
    );

    await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
    expect(screen.getByRole('alert')).toHaveTextContent(/model ID/i);
    await user.type(screen.getByLabelText(/Model ID/), 'gpt-6-luna');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(savedTarget()).toEqual({
      id: 'vertex:responses',
      config: {
        model: 'gpt-6-luna',
        ...shared,
        region: 'global',
        max_output_tokens: 48,
        store: false,
      },
    });

    await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'vertex');
    expect(savedTarget()).toEqual({
      id: 'vertex:gemini-3.8-flash',
      config: { ...shared, region: 'global', maxOutputTokens: 48 },
    });
  });

  it.each([
    { model: 'gemini-3.8-flash', config: { maxOutputTokens: 34 }, expected: 34 },
    {
      model: 'gemini-3.8-flash',
      config: { max_tokens: 64, generationConfig: { maxOutputTokens: '64' } },
      expected: 64,
    },
    {
      model: 'gemini-3.8-flash',
      config: { max_tokens: 128, passthrough: { generationConfig: { stopSequences: ['end'] } } },
      expected: 128,
    },
    {
      model: 'embedding:gemini-embedding-2',
      config: { generationConfig: { maxOutputTokens: 32 } },
      expected: undefined,
    },
    {
      model: 'video:veo-3.0-generate-001',
      config: { maxOutputTokens: 32 },
      expected: undefined,
    },
    {
      model: 'embedding:gemini-embedding-2',
      config: { max_tokens: 128, generationConfig: { maxOutputTokens: 32 } },
      expected: 128,
    },
    {
      model: 'gemini-3.8-flash',
      config: { generationConfig: { max_output_tokens: 57 } },
      expected: 57,
    },
    {
      model: 'gemini-3.8-flash',
      config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 56 } },
      expected: 56,
    },
    {
      model: 'gemini-3.8-flash',
      config: { maxOutputTokens: 34, passthrough: { generationConfig: { maxOutputTokens: 90 } } },
      expected: 90,
    },
    {
      model: 'gemini-3.8-flash',
      config: {
        maxOutputTokens: 34,
        passthrough: { generationConfig: { stopSequences: ['end'] } },
      },
      expected: undefined,
    },
    {
      model: 'interactions:gemini-omni-flash-preview',
      config: { maxOutputTokens: 34, generationConfig: { max_output_tokens: 56 } },
      expected: 56,
    },
    {
      model: 'gemini-omni-flash-preview',
      config: { maxOutputTokens: 34, generationConfig: { max_output_tokens: 56 } },
      expected: 56,
    },
    {
      model: 'gemini-omni-1.1-flash-preview',
      config: {
        maxOutputTokens: 34,
        generationConfig: { max_output_tokens: 56 },
        passthrough: { generation_config: { max_output_tokens: 82 } },
      },
      expected: 82,
    },
    {
      model: 'chat:gemini-robotics-er-2-preview',
      config: {
        maxOutputTokens: 34,
        generationConfig: { maxOutputTokens: 67, max_output_tokens: 56 },
      },
      expected: 56,
    },
    {
      model: 'live:gemini-live-2.5-flash-native-audio',
      config: {
        generationConfig: { maxOutputTokens: 56 },
        passthrough: { generationConfig: { maxOutputTokens: 90 } },
      },
      expected: 56,
    },
    {
      model: 'meta/llama-4-maverick-17b-128e-instruct-maas',
      config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 56 } },
      expected: 56,
    },
    {
      model: 'gemini-3.8-flash',
      config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: null } },
      expected: undefined,
    },
    {
      model: 'meta/llama-4-maverick-17b-128e-instruct-maas',
      config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: null } },
      expected: 34,
    },
    {
      model: 'claude-sonnet-5-5',
      config: { max_tokens: 48, maxOutputTokens: 34, generationConfig: { maxOutputTokens: 56 } },
      expected: 48,
    },
  ])(
    'carries the configured cap of $expected from $model to Responses',
    async ({ model, config, expected }) => {
      const user = userEvent.setup();
      render(<Editor initial={{ id: `vertex:${model}`, config }} />);

      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(expected);
    },
  );

  it('uses the Responses passthrough cap when switching to Gemini', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:responses:gpt-6-luna',
          config: { max_output_tokens: 32, passthrough: { max_output_tokens: 64 } },
        }}
      />,
    );
    await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'vertex');
    expect(savedTarget().config).toEqual({ region: 'global', maxOutputTokens: 64 });
  });

  it('edits and clears an Omni passthrough cap without reviving lower-priority limits', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:interactions:gemini-omni-flash-preview',
          config: {
            maxOutputTokens: 34,
            generationConfig: { max_output_tokens: 56, seed: 7 },
            passthrough: { generation_config: { max_output_tokens: 82, thinking_level: 'low' } },
          },
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
    expect(cap).toHaveValue(82);
    await replaceText(user, cap, '72');
    expect(cap).toHaveValue(72);
    expect(savedTarget().config).toEqual({
      maxOutputTokens: 34,
      generationConfig: { max_output_tokens: 56, seed: 7 },
      passthrough: { generation_config: { max_output_tokens: 72, thinking_level: 'low' } },
    });
    await user.clear(cap);
    expect(savedTarget().config).toEqual({
      generationConfig: { seed: 7 },
      passthrough: { generation_config: { thinking_level: 'low' } },
    });
  });

  it('edits a nested Gemini cap without changing its top-level fallback', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:gemini-3.8-flash',
          config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 56, seed: 7 } },
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    await replaceText(user, screen.getByRole('spinbutton', { name: 'Max Tokens' }), '72');
    expect(savedTarget().config).toEqual({
      maxOutputTokens: 34,
      generationConfig: { maxOutputTokens: 72, seed: 7 },
    });
  });

  it.each<[string, number]>([
    ['google:gemini-omni-flash-preview', 64],
    ['google:gemini-omni-1.1-flash', 64],
    ['google:gemini-3.5-transcribe', 64],
    ['google:gemini-robotics-er-2-preview', 64],
    ['google:interactions:gemini-omni-flash-preview', 64],
    ['google:chat:chat-bison', 32],
    ['google:gemini-omni-1.1-flash-preview', 32],
    ['google:gemini-4-argon', 32],
  ])('edits and transfers the effective cap in a retained %s editor', async (id, expected) => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id,
          config: {
            maxOutputTokens: 32,
            generationConfig: { maxOutputTokens: 64, max_output_tokens: 32, temperature: 0.4 },
          },
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(expected);
    await replaceText(user, cap, '72');
    if (id === 'google:chat:chat-bison') {
      // The legacy chat-bison model reads only the top-level limit.
      expect(savedTarget().config).toEqual({
        maxOutputTokens: 72,
        generationConfig: { maxOutputTokens: 64, max_output_tokens: 32, temperature: 0.4 },
      });
    } else {
      expect(savedTarget().config.generationConfig).toEqual({
        maxOutputTokens: 72,
        ...(expected === 64 && { max_output_tokens: 32 }),
        temperature: 0.4,
      });
    }
    await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
    expect(savedTarget().config.max_output_tokens).toBe(72);
  });

  it.each([
    {
      model: 'gemini-3.8-flash',
      key: 'maxOutputTokens',
      layer: 'generationConfig',
      siblings: { seed: 7 },
    },
    {
      model: 'responses:gpt-6-luna',
      key: 'max_output_tokens',
      layer: 'passthrough',
      siblings: { metadata: { suite: 'example' } },
    },
  ])(
    'keeps the $model cap in its layer during a keyboard replacement',
    async ({ model, key, layer, siblings }) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: `vertex:${model}`,
            config: { [key]: 34, [layer]: { [key]: 56, ...siblings } },
          }}
        />,
      );
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByRole('spinbutton', { name: /Max (Output )?Tokens/ });
      await user.click(cap);
      await user.keyboard('{Control>}a{/Control}{Backspace}72');
      expect(savedTarget().config).toEqual({ [key]: 34, [layer]: { [key]: 72, ...siblings } });

      await user.keyboard('{Control>}a{/Control}{Backspace}');
      await user.tab();
      expect(savedTarget().config).toEqual({ [layer]: siblings });
      await user.click(cap);
      await user.keyboard('88');
      expect(savedTarget().config).toEqual({ [key]: 88, [layer]: siblings });
    },
  );

  it('replaces a legacy Gemini cap before changing the model to Claude', async () => {
    const user = userEvent.setup();
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config: { max_tokens: 128 } }} />);
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByRole('spinbutton', { name: 'Max Tokens' });
    await replaceText(user, cap, '64');
    await replaceText(user, screen.getByLabelText(/Model ID/), 'vertex:claude-sonnet-5-5');
    expect(cap).toHaveValue(64);
    await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
    expect(savedTarget().config.max_output_tokens).toBe(64);
  });

  it.each([
    ['openai:chat:gpt-4.1', 'paste'],
    ['openai:chat:gpt-4.1', 'type'],
    ['openai:gpt-4.1', 'paste'],
    ['openai:gpt-4.1', 'type'],
  ])('carries the edited %s cap back to Gemini via %s', async (externalId, method) => {
    const user = userEvent.setup();
    const gemini = 'vertex:gemini-3.8-flash';
    render(
      <Editor
        initial={{
          id: gemini,
          config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 64, seed: 7 } },
        }}
      />,
    );
    const model = screen.getByLabelText(/Model ID/);
    await replaceText(user, model, externalId);
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByRole('spinbutton', { name: 'Max Tokens' });
    expect(cap).toHaveValue(64);
    await replaceText(user, cap, '72');
    expect(savedTarget().config.max_tokens).toBe(72);

    if (method === 'paste') {
      await replaceText(user, model, gemini);
    } else {
      await user.clear(model);
      await user.type(model, 'vertex:ge');
      await user.tab();
      await user.type(model, 'mini-3.8-flash');
    }
    expect(savedTarget()).toMatchObject({
      id: gemini,
      config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 72, seed: 7 } },
    });
    await replaceText(user, model, 'vertex:responses:gpt-6-luna');
    expect(savedTarget()).toEqual({
      id: 'vertex:responses:gpt-6-luna',
      config: { region: 'global', max_output_tokens: 72, store: false },
    });
  });

  it.each([
    {
      edit: 'backspace the external ID',
      origin: 'vertex:gemini-3.8-flash',
      config: { maxOutputTokens: 64 },
      destination: 'vertex:gemini-3.8-flash',
    },
    {
      edit: 'switch from a partial external ID directly to Vertex Responses',
      origin: 'vertex:gemini-3.8-flash',
      config: { maxOutputTokens: 32 },
      destination: 'vertex:responses:gpt-6-luna',
    },
    {
      edit: 'return to Claude with an external passthrough cap',
      origin: 'vertex:claude-sonnet-4-5-latest',
      config: { passthrough: { max_output_tokens: 48 } },
      destination: 'vertex:claude-sonnet-4-5-latest',
    },
    {
      edit: 'paste a shorter complete native ID',
      origin: 'vertex:gemini-3.8-flash-tts',
      config: { maxOutputTokens: 64 },
      destination: 'vertex:gemini-3.8-flash',
    },
    {
      edit: 'return to an initially uncapped native model',
      origin: 'vertex:gemini-3.8-flash',
      config: {},
      destination: 'vertex:gemini-3.8-flash',
    },
    {
      edit: 'type a PaLM model',
      origin: 'vertex:gemini-3.8-flash',
      config: { maxOutputTokens: 64 },
      destination: 'vertex:chat-bison',
    },
  ])(
    'carries the Responses cap when users $edit',
    async ({ edit, origin, config, destination }) => {
      const user = userEvent.setup();
      render(<Editor initial={{ id: origin, config }} />);
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, 'openai:responses:gpt-6-luna');
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      await replaceText(user, screen.getByLabelText('Max Output Tokens'), '72');
      const externalConfig = savedTarget().config;
      expect(
        externalConfig.passthrough?.max_output_tokens ?? externalConfig.max_output_tokens,
      ).toBe(72);

      if (edit === 'backspace the external ID') {
        await user.click(model);
        await user.keyboard('{End}' + '{Backspace}'.repeat('es:gpt-6-luna'.length));
        expect(model).toHaveValue('openai:respons');
        expect(savedTarget().config.max_output_tokens).toBe(72);
      }
      if (destination === 'vertex:responses:gpt-6-luna') {
        await user.click(model);
        await user.keyboard('{End}' + '{Backspace}'.repeat('ponses:gpt-6-luna'.length));
        expect(model).toHaveValue('openai:res');
      }
      if (edit === 'type a PaLM model') {
        await user.clear(model);
        await user.type(model, destination);
      } else {
        await replaceText(user, model, destination);
      }
      await user.tab();
      const key = destination.startsWith('vertex:responses:')
        ? 'max_output_tokens'
        : destination.includes('claude')
          ? 'max_tokens'
          : 'maxOutputTokens';
      expect(savedTarget()).toMatchObject({ id: destination, config: { [key]: 72 } });
    },
  );

  it.each([
    { completion: 56, expected: 56 },
    { completion: undefined, expected: 48 },
  ])(
    'uses and clears the configured GPT-6 Chat cap when max_completion_tokens is $completion',
    async ({ completion, expected }) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: 'openai:chat:gpt-6-luna',
            config: {
              max_tokens: 32,
              ...(completion !== undefined && { max_completion_tokens: completion }),
              passthrough: { max_tokens: 48, seed: 7 },
            },
          }}
        />,
      );
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByRole('spinbutton', { name: 'Max Tokens' });
      expect(cap).toHaveValue(expected);
      await user.clear(cap);
      expect(savedTarget().config).toEqual({ passthrough: { seed: 7 } });
    },
  );

  it('retains the destination Gemini cap when the source Claude model has no cap', async () => {
    const user = userEvent.setup();
    const config = { generationConfig: { maxOutputTokens: 32, temperature: 0.3 } };
    render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'google:gemini-3.8-flash');
    expect(savedTarget()).toEqual({ id: 'google:gemini-3.8-flash', config });
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    expect(screen.getByLabelText('Max Tokens')).toHaveValue(32);
  });

  it.each([
    { maxOutputTokens: 64, temperature: 0.3 },
    { maxOutputTokens: 32, generationConfig: { maxOutputTokens: 64, temperature: 0.3 } },
  ])('edits and clears the effective cap after switching to Google Live: %j', async (config) => {
    const user = userEvent.setup();
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'google:live:gemini-2.0-flash-exp');
    expect(savedTarget().config.max_tokens).toBeUndefined();
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(64);
    await replaceText(user, cap, '72');
    const edited = savedTarget().config;
    expect(edited.generationConfig?.maxOutputTokens ?? edited.maxOutputTokens).toBe(72);
    await user.clear(cap);
    expect(cap).toHaveValue(null);
    const cleared = savedTarget().config;
    expect(cleared.maxOutputTokens).toBeUndefined();
    expect(cleared.max_tokens).toBeUndefined();
    expect(cleared.generationConfig?.maxOutputTokens).toBeUndefined();
    expect(cleared.generationConfig?.temperature ?? cleared.temperature).toBe(0.3);
  });

  it.each(['paste', 'type', 'external Responses'])(
    'retains the cap when changing to a reasoning Chat model via %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: 'vertex:gemini-3.8-flash',
            config: { maxOutputTokens: 64, max_tokens: 64 },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      let expected = 64;
      if (method === 'external Responses') {
        await replaceText(user, model, 'openai:responses:gpt-6-luna');
        await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
        await replaceText(user, screen.getByLabelText('Max Output Tokens'), '72');
        expected = 72;
      }
      if (method === 'type') {
        await user.clear(model);
        await user.type(model, 'openai:chat:o3');
      } else {
        await replaceText(user, model, 'openai:chat:o3');
      }
      expect(savedTarget().config.max_completion_tokens).toBe(expected);
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(expected);
    },
  );

  it('uses the API host to edit the destination GPT-6 Chat cap', async () => {
    const user = userEvent.setup();
    const config = {
      apiHost: 'api.openai.com',
      apiBaseUrl: 'https://openrouter.ai/api/v1',
      maxOutputTokens: 64,
      max_completion_tokens: 64,
      passthrough: { max_tokens: 32 },
    };
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config }} />);
    await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat:gpt-6-luna');
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(64);
    await replaceText(user, cap, '72');
    expect(savedTarget().config).toEqual({ ...config, max_completion_tokens: 72 });
  });

  it.each([
    {
      id: 'azure:chat:gpt-6-luna',
      env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
      overrides: {},
    },
    {
      id: 'azureopenai:chat:gpt-6-luna',
      env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
      overrides: {},
    },
    {
      id: 'azure:chat:custom-deployment',
      env: {},
      overrides: { modelName: 'gpt-6-luna', apiBaseUrl: 'https://openrouter.ai/api/v1' },
    },
    { id: 'azure:chat:gpt-6-luna', env: {}, overrides: {} },
  ])(
    'keeps Azure cap precedence for a retained $id target: $overrides',
    async ({ id, env, overrides }) => {
      const user = userEvent.setup();
      const config = {
        ...overrides,
        max_tokens: 64,
        max_completion_tokens: 64,
        passthrough: { max_tokens: 32, user: 'fixture' },
      };
      render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config, env }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), id);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(64);
      await replaceText(user, cap, '72');
      const { max_tokens: _legacyCap, ...migratedConfig } = config;
      expect(savedTarget().config).toEqual({ ...migratedConfig, max_completion_tokens: 72 });
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(72);
    },
  );

  it('edits and clears the Azure passthrough completion cap', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'azure:chat:gpt-6-luna',
          env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
          config: {
            max_tokens: 16,
            max_completion_tokens: 64,
            passthrough: { max_tokens: 32, max_completion_tokens: 48, user: 'fixture' },
          },
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Tokens');
    expect(cap).toHaveValue(48);
    await replaceText(user, cap, '72');
    expect(savedTarget().config.passthrough).toEqual({
      max_tokens: 32,
      max_completion_tokens: 72,
      user: 'fixture',
    });
    await user.clear(cap);
    expect(savedTarget().config).toEqual({ passthrough: { user: 'fixture' } });
  });

  it.each(['paste', 'type', 'type then paste suffix', 'type then replace', 'replace twice'])(
    'preserves the source cap across one model ID edit using %s',
    async (method) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            config: { max_tokens: 64, passthrough: { max_tokens: 32 } },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      const destination = 'openai:chat:gpt-6-luna';
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else if (method === 'replace twice') {
        await replaceText(user, model, 'openai:chat:gpt-4.1');
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        if (method === 'type') {
          await user.type(model, destination);
        } else {
          await user.type(model, 'openai:chat:g');
          if (method === 'type then paste suffix') {
            await user.paste('pt-6-luna');
          } else {
            await replaceText(user, model, destination);
          }
        }
      }
      expect(savedTarget().id).toBe(destination);
      expect(savedTarget().config.max_completion_tokens).toBe(64);
      expect(savedTarget().config.passthrough.max_tokens).toBe(32);
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(64);
    },
  );

  it.each(['paste', 'type', 'partial blur', 'bare Chat'])(
    'preserves an external source cap after remount using %s',
    async (method) => {
      const user = userEvent.setup();
      const { unmount } = render(
        <Editor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            config: { max_tokens: 64, max_completion_tokens: 32 },
          }}
        />,
      );
      await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:responses:gpt-6-luna');
      const retained = savedTarget();
      expect(retained.config.max_output_tokens).toBe(64);
      unmount();
      render(<Editor initial={retained} />);
      const model = screen.getByLabelText(/Model ID/);
      const destination = method === 'bare Chat' ? 'openai:chat' : 'openai:chat:gpt-6-luna';
      if (method === 'paste') {
        await replaceText(user, model, destination);
      } else {
        await user.clear(model);
        await user.type(model, 'openai:ch');
        if (method === 'partial blur') {
          await user.tab();
        }
        await user.type(model, destination.slice('openai:ch'.length));
      }
      await user.tab();
      expect(savedTarget().id).toBe(destination);
      expect(savedTarget().config.max_completion_tokens).toBe(64);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      expect(screen.getByLabelText('Max Tokens')).toHaveValue(64);
    },
  );

  it.each([
    { id: 'azure:chat:gpt-6-astra', shared: false },
    { id: 'azureopenai:chat:GPT-6-ASTRA', shared: false },
    { id: 'azure:chat:gpt-6-luna', shared: true },
    { id: 'azure:chat:gpt-6.2-astra', shared: true },
    { id: 'azure:chat:gpt-6-unknown', shared: false },
    {
      id: 'azure:chat:deployment',
      modelName: 'gpt-6-luna',
      model: 'gpt-6-astra',
      shared: false,
    },
    {
      id: 'azure:chat:deployment',
      modelName: 'gpt-6-astra',
      model: 'gpt-6-luna',
      shared: true,
    },
  ])(
    'edits the effective Azure completion cap for $id with override $model',
    async ({ id, shared, modelName, model }) => {
      const user = userEvent.setup();
      const config = {
        ...(modelName && { modelName }),
        passthrough: { max_tokens: 32, seed: 7, ...(model && { model }) },
      };
      render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), id);
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(shared ? 32 : null);
      await replaceText(user, cap, '72');
      expect(savedTarget().config).toEqual({ ...config, max_completion_tokens: 72 });
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(72);
    },
  );

  it.each([
    ['gpt-6-astra', undefined],
    ['gpt-6-sol', 32],
    ['gpt-6-luna', 32],
    ['gpt-6.1-sol', 32],
    ['gpt-6.1-terra', 32],
    ['gpt-6.2-astra', 32],
    ['gpt-6.2-sol', 32],
    ['prod-gpt-6-astra-2026-09-29', undefined],
    ['GPT-6-LUNA', 32],
    ['ft:gpt-6-luna:org:run:id', 32],
    ['ft:gpt-4.1:org:compare-gpt-6-luna:id', undefined],
  ])('matches Azure cap precedence for the full deployment %s', (deployment, expected) => {
    expect(
      getVertexTokenLimit({
        id: `azureopenai:chat:${deployment}`,
        config: { passthrough: { max_tokens: 32 } },
      }),
    ).toBe(expected);
  });

  it.each([
    { model: 'gpt-6-astra', completion: null, rawCompletion: undefined, expected: 48 },
    { model: 'gpt-6-astra', completion: 64, rawCompletion: null, expected: null },
    { model: 'gpt-6-astra', completion: 64, rawCompletion: 56, expected: 56 },
    { model: 'gpt-6-luna', completion: null, rawCompletion: undefined, expected: null },
  ])(
    'preserves Azure $model null precedence with $completion and $rawCompletion',
    async ({ model, completion, rawCompletion, expected }) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: `azure:chat:${model}`,
            config: {
              max_tokens: 48,
              max_completion_tokens: completion,
              passthrough: {
                max_tokens: 32,
                ...(rawCompletion !== undefined && { max_completion_tokens: rawCompletion }),
                seed: 7,
              },
            },
          }}
        />,
      );
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(expected);
      await replaceText(user, cap, '72');
      expect(getVertexTokenLimit(savedTarget())).toBe(72);
      await user.clear(cap);
      expect(savedTarget().config).toEqual({ passthrough: { seed: 7 } });
    },
  );

  it.each([false, true])(
    'uses the current cap for a new model edit after blur (edit=%s)',
    async (edit) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: 'vertex:claude-sonnet-5-5',
            config: { max_tokens: 64, passthrough: { max_tokens: 32 } },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, 'openai:chat:gpt-4.1');
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(32);
      if (edit) {
        await replaceText(user, cap, '72');
      }
      await replaceText(user, model, 'openai:chat:gpt-6-luna');
      expect(savedTarget().config.max_completion_tokens).toBe(edit ? 72 : 32);
    },
  );

  it.each([
    { env: { OPENAI_API_HOST: 'openrouter.ai/api' }, endpoint: {}, expected: 64 },
    {
      env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
      endpoint: {},
      expected: 64,
    },
    { env: { OPENAI_BASE_URL: 'https://openrouter.ai/api/v1' }, endpoint: {}, expected: 64 },
    {
      env: {
        OPENAI_API_HOST: '',
        OPENAI_API_BASE_URL: '',
        OPENAI_BASE_URL: 'https://openrouter.ai/api/v1',
      },
      endpoint: {},
      expected: 64,
    },
    {
      env: {
        OPENAI_API_HOST: 'api.openai.com',
        OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1',
      },
      endpoint: {},
      expected: 32,
    },
    {
      env: { OPENAI_API_HOST: 'openrouter.ai/api' },
      endpoint: { apiBaseUrl: 'https://api.openai.com/v1' },
      expected: 32,
    },
    {
      env: { OPENAI_API_BASE_URL: 'https://openrouter.ai/api/v1' },
      endpoint: { apiHost: '', apiBaseUrl: '' },
      expected: 64,
    },
    { env: {}, endpoint: {}, expected: 32 },
  ])(
    'honors explicit endpoint precedence when editing a retained Chat target: %j',
    async ({ env, endpoint, expected }) => {
      const user = userEvent.setup();
      const config = {
        ...endpoint,
        maxOutputTokens: 32,
        max_tokens: 64,
        max_completion_tokens: 32,
        passthrough: { max_tokens: 64, user: 'fixture' },
      };
      render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config, env }} />);
      await replaceText(user, screen.getByLabelText(/Model ID/), 'openai:chat');
      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByLabelText('Max Tokens');
      expect(cap).toHaveValue(expected);
      await replaceText(user, cap, '72');
      const { max_tokens: _legacyCap, ...migratedConfig } = config;
      expect(savedTarget().config).toEqual({
        ...migratedConfig,
        ...(expected === 64
          ? { passthrough: { max_tokens: 72, user: 'fixture' } }
          : { max_completion_tokens: 72 }),
      });
      await user.selectOptions(screen.getByLabelText('Vertex AI API'), 'responses');
      expect(savedTarget().config.max_output_tokens).toBe(72);
      expect(savedTarget().env).toEqual(env);
    },
  );

  it('keeps a cleared external Responses cap unset when renaming the model', async () => {
    const user = userEvent.setup();
    render(<Editor initial={{ id: 'vertex:claude-sonnet-5-5', config: { max_tokens: 64 } }} />);
    const model = screen.getByLabelText(/Model ID/);
    await replaceText(user, model, 'openai:responses:gpt-6-luna');
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByLabelText('Max Output Tokens');
    expect(cap).toHaveValue(64);
    await user.clear(cap);
    await replaceText(user, model, 'openai:responses:gpt-6.2-sol');
    expect(cap).toHaveValue(null);
    expect(savedTarget().config).not.toHaveProperty('max_output_tokens');
  });

  it('edits the Gemini cap while typing a full Responses provider ID', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:gemini-3.8-flash',
          config: { maxOutputTokens: 34, generationConfig: { maxOutputTokens: 56 } },
        }}
      />,
    );
    const model = screen.getByLabelText(/Model ID/);
    await user.clear(model);
    await user.type(model, 'vertex:res');
    await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
    const cap = screen.getByRole('spinbutton', { name: 'Max Tokens' });
    expect(cap).toHaveValue(56);
    await replaceText(user, cap, '60');
    await user.type(model, 'ponses:');
    await user.type(screen.getByLabelText(/Model ID/), 'gpt-6-luna');
    expect(savedTarget()).toEqual({
      id: 'vertex:responses',
      config: { region: 'global', max_output_tokens: 60, store: false, model: 'gpt-6-luna' },
    });
  });

  it.each([false, true])(
    'uses the last complete model when typing a Responses ID (blur=%s)',
    async (blur) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id: 'vertex:gemini-3.8-flash',
            config: {
              max_tokens: 48,
              maxOutputTokens: 34,
              generationConfig: { maxOutputTokens: 56 },
            },
          }}
        />,
      );
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, 'vertex:claude-sonnet-5-5');
      await user.clear(model);
      await user.type(model, 'vertex:res');
      if (blur) {
        await user.tab();
      }
      await user.type(model, 'ponses:');
      await user.type(screen.getByLabelText(/Model ID/), 'gpt-6-luna');
      expect(savedTarget().config.max_output_tokens).toBe(48);
    },
  );

  it.each(['vertex:responses:gpt-6-luna', 'vertex:gpt-6-luna'])('switches to %s', async (id) => {
    const user = userEvent.setup();
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config: {} }} />);

    const model = screen.getByLabelText(/Model ID/);
    await replaceText(user, model, 'vertex:claude-sonnet-5-5');
    expect(screen.getByLabelText('Vertex AI API')).toHaveValue('vertex');
    expect(savedTarget()).toEqual({ id: 'vertex:claude-sonnet-5-5', config: {} });

    await replaceText(user, model, id);
    expect(screen.getByLabelText('Vertex AI API')).toHaveValue('responses');
    expect(screen.getByLabelText(/Model ID/)).toHaveValue('gpt-6-luna');
    expect(savedTarget()).toEqual({
      id,
      config: { region: 'global', store: false },
    });
  });

  it('edits a configured model without changing the route and flags conflicting overrides', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:responses',
          config: { model: 'a', passthrough: { model: 'model:v1' } },
        }}
      />,
    );
    const model = screen.getByLabelText(/Model ID/);
    expect(model).toHaveValue('a');
    expect(screen.getByRole('alert')).toHaveTextContent('passthrough.model');
    await replaceText(user, model, 'openai:responses:gpt-6-luna');
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a bare OpenAI model ID');
    await replaceText(user, model, 'vertex:gpt-6.2-sol');
    expect(model).toHaveValue('gpt-6.2-sol');
    expect(screen.getByRole('alert')).toHaveTextContent('passthrough.model');
    await replaceText(user, model, 'vertex:responses:model:v1');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(savedTarget()).toEqual({
      id: 'vertex:responses',
      config: { model: 'model:v1', passthrough: { model: 'model:v1' } },
    });
  });

  it.each(['vertex:responses:gpt-6-luna', 'vertex:responses'])(
    'edits a saved Responses target %s, including clearing optional values',
    async (id) => {
      const user = userEvent.setup();
      render(
        <Editor
          initial={{
            id,
            config: {
              ...(id === 'vertex:responses' && { model: 'gpt-6-luna' }),
              projectId: 'preview-project',
              apiBaseUrl: 'https://example.com/v1',
              max_output_tokens: 32,
              passthrough: { max_output_tokens: 48, metadata: { suite: 'example' } },
            },
          }}
        />,
      );

      expect(screen.getByText(/Google OAuth credentials are sent to that endpoint/)).toBeVisible();
      const model = screen.getByLabelText(/Model ID/);
      await replaceText(user, model, 'vertex:gemini-3.8-flash');
      expect(model).toHaveAttribute('aria-invalid', 'true');
      await user.clear(model);
      await user.type(model, ' vertex:responses:model:v1 ');
      expect(model).toHaveValue('model:v1');
      expect(model).toHaveAttribute('aria-invalid', 'false');

      const project = screen.getByLabelText('Google Cloud Project ID');
      await replaceText(user, project, ' another-project ');
      expect(savedTarget().config.projectId).toBe('another-project');
      await user.clear(project);

      await user.click(screen.getByRole('button', { name: /Advanced Configuration/ }));
      const cap = screen.getByRole('spinbutton', { name: 'Max Output Tokens' });
      expect(cap).toHaveValue(48);
      await replaceText(user, cap, '64');
      expect(savedTarget().config).toMatchObject({
        max_output_tokens: 32,
        passthrough: { max_output_tokens: 64, metadata: { suite: 'example' } },
      });
      await user.clear(cap);

      expect(savedTarget()).toEqual({
        id: id === 'vertex:responses' ? id : 'vertex:responses:model:v1',
        config: {
          ...(id === 'vertex:responses' && { model: 'model:v1' }),
          apiBaseUrl: 'https://example.com/v1',
          passthrough: { metadata: { suite: 'example' } },
        },
      });
    },
  );
});
