import { screen, within } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { importTarget, recordEvent, resetWizard, settings, wizard } from './wizardTestutils';

beforeEach(resetWizard);
const card = (name: RegExp) => screen.getByRole('button', { name });
const search = () => screen.getByLabelText('Search providers');

it('filters by category and search without replacing the selected target', async () => {
  const target = { id: 'openai:private-model', label: 'Private', config: { temperature: 0.2 } };
  importTarget(target);
  const { user } = wizard();
  expect(
    screen.getByText('GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, and GPT-6 Luna'),
  ).toBeVisible();
  await user.click(card(/^Agent Frameworks/));
  expect(recordEvent).toHaveBeenCalledWith('feature_used', {
    feature: 'redteam_provider_tag_filtered',
    tag: 'agents',
  });
  await user.type(search(), 'oPeNaI');
  expect(screen.getByText('OpenAI Agents SDK')).toBeVisible();
  expect(screen.queryByText('OpenAI')).toBeNull();
  expect(screen.queryByText('LangChain')).toBeNull();
  await user.click(card(/^Clear provider search/));
  expect(screen.getByText('LangChain')).toBeVisible();
  expect(screen.queryByText('Python')).toBeNull();
  await user.click(card(/^All /));
  expect(screen.getByText('Python')).toBeVisible();
  expect(settings().config.target).toEqual(target);

  await user.click(screen.getByText('OpenAI'));
  expect(settings().config.target).toEqual(target);
});

it.each([
  ['LiteLLM', 'litellm', 'litellm:openai/gpt-6.2-sol'],
  ['Vercel AI Gateway', 'vercel', 'vercel:openai/gpt-6.2-sol'],
])('sets the selected gateway %s and preserves the configured name', async (name, type, id) => {
  importTarget({ id: 'openai:private-model', label: 'Assistant', config: { temperature: 0.2 } });
  const { user } = wizard();
  await user.click(card(new RegExp('^' + name)));
  expect(settings().providerType).toBe(type);
  expect(settings().config.target).toEqual({ id, label: 'Assistant', config: {} });
});

it('starts new Azure targets with stateless v1 Responses', async () => {
  importTarget({ id: 'openai:private-model', label: 'Assistant', config: { temperature: 0.2 } });
  const { user } = wizard();
  await user.click(card(/^Azure OpenAI/));
  expect(settings().providerType).toBe('azure');
  expect(settings().config.target).toEqual({
    id: 'azure:responses:your-deployment-name',
    label: 'Assistant',
    config: { apiVersion: 'v1', omitDefaults: true, store: false },
  });
});

it('offers links to provider guides without switching the configured target', async () => {
  const target = { id: 'openai:private-model', label: 'Private', config: { temperature: 0.2 } };
  importTarget(target);
  const { user } = wizard();
  const link = (name: string) =>
    within(screen.getByText(name).closest<HTMLElement>('[role="button"]')!).getByRole('link');
  for (const [name, path] of [
    ['OpenAI', '/openai'],
    ['A2A Agent', '/a2a'],
    ['Open Interpreter', '/openinterpreter'],
    ['Go', '/go'],
    ['HTTP/HTTPS Endpoint', '/http'],
    ['Custom Target', ''],
    ['AWS Bedrock', '/aws-bedrock'],
  ]) {
    expect(link(name)).toHaveAttribute('href', 'https://www.promptfoo.dev/docs/providers' + path);
  }
  const guide = link('A2A Agent');
  expect(guide).toHaveAttribute('target', '_blank');
  await user.click(guide);
  expect(settings().config.target).toEqual(target);
});

it('selects Codex Security by keyboard after a security search and replaces stale settings', async () => {
  importTarget({ id: 'openai:private-model', label: 'App', config: {} });
  const { user } = wizard();
  expect(screen.queryByText('GitHub Models')).toBeNull();
  card(/^HTTP\/HTTPS Endpoint/).focus();
  await user.keyboard(' ');
  expect(settings().config.target.id).toBe('http');
  await user.type(search(), 'security');
  const option = card(/^Codex Security SDK/);
  expect(within(option).getByRole('link')).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/openai-codex-security',
  );
  option.focus();
  await user.keyboard('{Enter}');
  expect(settings().providerType).toBe('codex-security');
  expect(settings().config.target).toEqual({
    id: 'openai:codex-security:gpt-5.6-luna',
    label: 'App',
    config: {
      operation: 'security-scan',
      repository: '',
      auth: 'auto',
      model_reasoning_effort: 'high',
      max_cost_usd: 1,
    },
  });
  expect(recordEvent).toHaveBeenCalledWith('feature_used', {
    feature: 'redteam_provider_type_selected',
    provider_type: 'codex-security',
    provider_label: 'Codex Security SDK',
    provider_tag: 'agents',
  });
});

it('selects the read-only Codex SDK and links its own guide', async () => {
  importTarget({ id: 'openai:private-model', label: 'App', config: {} });
  const { user } = wizard();
  await user.type(search(), 'codex');
  const option = card(/^OpenAI Codex SDK/);
  expect(within(option).getByRole('link')).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/openai-codex-sdk',
  );
  await user.click(option);
  expect(settings().providerType).toBe('codex-sdk');
  expect(settings().config.target).toEqual({
    id: 'openai:codex-sdk',
    label: 'App',
    config: { sandbox_mode: 'read-only' },
  });
});
