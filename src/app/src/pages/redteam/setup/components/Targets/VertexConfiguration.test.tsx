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
    'carries the effective cap of $expected from $model to Responses',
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
    await user.clear(cap);
    expect(savedTarget().config).toEqual({
      generationConfig: { seed: 7 },
      passthrough: { generation_config: { thinking_level: 'low' } },
    });
  });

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
    await user.clear(cap);
    await user.type(cap, '64');
    expect(savedTarget().config.max_output_tokens).toBe(64);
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
