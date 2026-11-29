import { useState } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import VertexConfiguration from './VertexConfiguration';

import type { ProviderOptions } from '../../types';

function Editor({ initial }: { initial: ProviderOptions }) {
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
      <VertexConfiguration selectedTarget={target} updateCustomTarget={updateTarget} />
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
      id: 'vertex:responses:gpt-6-luna',
      config: { ...shared, region: 'global', max_output_tokens: 48, store: false },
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
      expected: 67,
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
      id: 'vertex:responses:gpt-6-luna',
      config: { region: 'global', max_output_tokens: 60, store: false },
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

  it('keeps native IDs on the existing route and switches on a full Responses ID', async () => {
    const user = userEvent.setup();
    render(<Editor initial={{ id: 'vertex:gemini-3.8-flash', config: {} }} />);

    const model = screen.getByLabelText(/Model ID/);
    await replaceText(user, model, 'vertex:claude-sonnet-5-5');
    expect(screen.getByLabelText('Vertex AI API')).toHaveValue('vertex');
    expect(savedTarget()).toEqual({ id: 'vertex:claude-sonnet-5-5', config: {} });

    await replaceText(user, model, 'vertex:responses:gpt-6-luna');
    expect(screen.getByLabelText('Vertex AI API')).toHaveValue('responses');
    expect(screen.getByLabelText(/Model ID/)).toHaveValue('gpt-6-luna');
    expect(savedTarget()).toEqual({
      id: 'vertex:responses:gpt-6-luna',
      config: { region: 'global', store: false },
    });
  });

  it('edits a saved Responses target, including clearing optional values', async () => {
    const user = userEvent.setup();
    render(
      <Editor
        initial={{
          id: 'vertex:responses:gpt-6-luna',
          config: {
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
    await replaceText(user, model, ' vertex:responses:gpt-6.2-sol ');
    expect(model).toHaveValue('gpt-6.2-sol');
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
      id: 'vertex:responses:gpt-6.2-sol',
      config: {
        apiBaseUrl: 'https://example.com/v1',
        passthrough: { metadata: { suite: 'example' } },
      },
    });
  });
});
