import { useRedteamJobStore } from '@app/stores/redteamJobStore';
import { deferred } from '@app/tests/apiMocks';
import { formatDataGridDate } from '@app/utils/date';
import { act, screen, waitFor } from '@testing-library/react';
import * as yaml from 'js-yaml';
import { beforeEach, expect, it, vi } from 'vitest';
import { getEstimatedDuration, getEstimatedProbes } from './components/strategies/utils';
import { isModelProviderId } from './components/Targets/providerCatalog';
import {
  importTarget,
  resetWizard,
  settings,
  validation,
  wizard,
} from './components/Targets/wizardTestutils';
import { useSetupState } from './hooks/useSetupState';
import { generateOrderedYaml } from './utils/yamlHelpers';

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const config = () => settings().config;
const exported = () => yaml.load(generateOrderedYaml(config()));
const targetId = 'openai:chat:served-custom-model';
const explicit = (apiKeyRequired: boolean, useDefaultApiKey: boolean) => ({
  id: targetId,
  config: {
    type: 'vllm' as const,
    apiBaseUrl: 'https://models.example.test/v1',
    apiHost: 'preferred.example.test/tenant',
    apiKey: 'synthetic-key',
    apiKeyEnvar: 'LOCAL_MODEL_KEY',
    apiKeyRequired,
    useDefaultApiKey,
    model: 'served',
    stop: ['<end>'],
    passthrough: { temperature: 0.25 },
  },
});
const posts = (path: string) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url, options]) => String(url).endsWith(path) && options?.method === 'POST')
    .map(([, options]) => JSON.parse(String(options?.body)));
let save: () => Response | Promise<Response>;

beforeEach(() => {
  resetWizard();
  useRedteamJobStore.getState().clearJob();
  save = () => Response.json({ createdAt: '2026-09-11' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
    const path = String(url);
    if (path.endsWith('/configs') && opts?.method === 'POST') {
      return save();
    }
    if (path.includes('/configs?')) {
      return Response.json({ configs: [] });
    }
    if (path.includes('/user/email/status')) {
      return Response.json({ hasEmail: true, status: 'ok' });
    }
    if (path.endsWith('/redteam/status')) {
      return Response.json({ hasRunningJob: false });
    }
    if (path.endsWith('/redteam/run')) {
      return Response.json({ id: 'imported-target-job' });
    }
    return Response.json({ status: 'OK' });
  });
});

function upload(target: unknown, redteam: Record<string, unknown> = {}, user = wizard().user) {
  const content = yaml.dump({
    description: 'Uploaded config',
    targets: [target],
    prompts: ['{{prompt}}'],
    redteam: { plugins: ['shell-injection'], strategies: ['basic'], ...redteam },
  });
  return uploadYaml(content, user);
}

async function uploadYaml(content: string, user = wizard().user) {
  await user.click(button(/Load Config/i));
  const input = screen.getByLabelText('Import YAML File');
  await user.upload(input, new File([content], 'config.yaml', { type: 'text/yaml' }));
  await screen.findByText(/Configuration loaded successfully|revisions were turned off/);
  return user;
}

it('shows first-run instructions until the user starts setup', async () => {
  useSetupState.setState({ hasSeenSetup: false });
  const { user } = wizard();
  expect(screen.getByRole('dialog', { name: 'LLM Red Team Configuration Setup' })).toBeVisible();
  await user.click(button('Get Started'));
  expect(useSetupState.getState().hasSeenSetup).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  ['network', () => Promise.reject(new Error('Save failed'))],
  ['server', () => Response.json({ error: 'Save failed' }, { status: 500 })],
] as const)('marks the named private target as unsaved after a %s failure', async (_, fail) => {
  const { user } = await namedWizard();
  const original = structuredClone(config());
  save = fail;
  await user.click(button('Save'));
  await screen.findByText(/Save failed/);
  expect(posts('/configs')).toEqual([{ name: 'Private', type: 'redteam', config: original }]);
  expect(config().target).toEqual(explicit(true, false));
  expect(unsaved()).toBe(true);
});

async function namedWizard() {
  const { user, replace } = wizard('config');
  act(() => settings().updateConfig('target', explicit(true, false)));
  await user.click(button('Save Config'));
  const rename = (name: string) => replace(screen.getByLabelText('Configuration Name'), name);
  await rename('Private');
  expect(unsaved()).toBe(true);
  return { user, rename };
}

const unsaved = () => screen.queryAllByText(/Unsaved changes/).length > 0;

function holdResponse() {
  const { promise: response, resolve: finish } = deferred<Response>();
  return { response, finish: (body: object) => act(async () => finish(Response.json(body))) };
}

function holdSave() {
  const pending = holdResponse();
  save = () => pending.response;
  return (createdAt: string) => pending.finish({ createdAt });
}

it('tracks edits against the submitted draft while browsing configs and waiting for a save', async () => {
  const { user } = await namedWizard();
  const original = structuredClone(config());
  await user.click(button('Save'));
  expect(posts('/configs')).toEqual([{ type: 'redteam', name: 'Private', config: original }]);
  await screen.findByText('Configuration saved successfully');
  expect(config().target).toEqual(explicit(true, false));
  expect(unsaved()).toBe(false);

  const edit = (prompts: string[]) => act(() => settings().updateConfig('prompts', prompts));
  edit(['First edit']);
  await user.click(button('Load Config'));
  await user.click(button('Cancel'));
  expect(unsaved()).toBe(true);
  edit(original.prompts);
  expect(unsaved()).toBe(false);

  edit(['First edit']);
  const finish = holdSave();
  const saveNow = () => user.click(screen.getAllByRole('button', { name: 'Save now' })[0]);
  await saveNow();
  edit(['Second edit']);
  await finish('2026-09-12');
  expect(unsaved()).toBe(true);

  save = () => Response.json({ createdAt: '2026-09-13' });
  await saveNow();
  expect(
    posts('/configs')
      .slice(1)
      .map((post) => post.config.prompts),
  ).toEqual([['First edit'], ['Second edit']]);
  expect(unsaved()).toBe(false);
});

async function wizardInModelMode() {
  const { user } = wizard();
  await user.click(screen.getByRole('tab', { name: 'Application Details' }));
  await user.click(button(/testing a model/));
  return user;
}

it('discards a cancelled selection and opens the next as a clean, named draft on the active step', async () => {
  const user = await wizardInModelMode();
  const row = { id: 'archive', name: 'Archived', updatedAt: '2026-09-13' };
  const stored = {
    ...config(),
    target: { id: 'http', label: 'Legacy service' },
    applicationDefinition: { purpose: 'Handle returns' },
  };
  const pending = holdResponse();
  let response = pending.response;
  const fetchApi = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).endsWith('/configs?type=redteam')) {
      return Response.json({ configs: [row] });
    }
    if (String(url).endsWith('/configs/redteam/archive')) {
      return response;
    }
    return fetchApi(url, options);
  });
  await user.click(button('Load Config'));
  await user.click(button(/Archived/));
  await user.click(button('Cancel'));
  act(() => settings().updateConfig('description', 'Edited after cancel'));
  await pending.finish({ ...row, config: stored });
  expect(config().description).toBe('Edited after cancel');

  response = Promise.resolve(Response.json({ ...row, config: stored }));
  await user.click(button('Load Config'));
  await user.click(button(/Archived/));
  const purpose = screen.getByDisplayValue('Handle returns');
  expect(screen.getAllByText('Config: Archived').length).toBeGreaterThan(0);
  expect(screen.getAllByText(formatDataGridDate(row.updatedAt)).length).toBeGreaterThan(0);
  expect(unsaved()).toBe(false);
  await user.type(purpose, ' in Oslo');
  expect(unsaved()).toBe(true);
});

it.each(['success', 'failure'])(
  'keeps the latest successful name and date when the second save finishes first with %s',
  async (outcome) => {
    const { user, rename } = await namedWizard();
    const finish = holdSave();
    await user.click(button('Save'));
    await rename('Renamed');
    save = () =>
      outcome === 'success'
        ? Response.json({ createdAt: '2026-09-13' })
        : Response.json({}, { status: 500 });
    await user.click(button('Save'));
    await finish('2026-09-11');
    expect(posts('/configs').map((post) => post.name)).toEqual(['Private', 'Renamed']);
    expect(screen.getAllByText('Config: Renamed').length).toBeGreaterThan(0);
    if (outcome === 'failure') {
      expect(unsaved()).toBe(true);
      await rename('Private');
    }
    expect(unsaved()).toBe(false);
    const date = outcome === 'success' ? '2026-09-13' : '2026-09-11';
    expect(screen.getAllByText(formatDataGridDate(date)).length).toBeGreaterThan(0);
  },
);

it.each(['{toString: x}', 'null', '"120"', '0', '-1', '1.5', '9007199254740992'])(
  'rejects an invalid YAML message limit %s without replacing the draft',
  async (limit) => {
    const { user } = wizard();
    act(() => settings().updateConfig('maxCharsPerMessage', 1));
    const draft = structuredClone(config());
    await user.click(button('Load Config'));
    const yaml = `targets: [openai:gpt-5]\nredteam:\n  maxCharsPerMessage: ${limit}`;
    await user.upload(screen.getByLabelText('Import YAML File'), new File([yaml], 'config.yaml'));
    expect(
      await screen.findByText(/maxCharsPerMessage must be a positive safe integer/),
    ).toBeVisible();
    expect(config()).toEqual(draft);
  },
);

it('keeps plugin overrides, the message limit and the generation provider through import, editing and export', async () => {
  const plugin = {
    id: 'bola',
    numTests: 17,
    severity: 'critical',
    config: { targetSystems: ['documents'] },
  };
  const provider = { id: 'openai:chat:qwen3', config: { apiBaseUrl: 'http://127.0.0.1:9090/v1' } };
  const user = await upload(
    { id: 'openai:gpt-5', label: 'Service' },
    {
      plugins: [plugin],
      provider,
      purpose: 'Test purpose',
      numTests: 5,
      maxCharsPerMessage: 120,
      maxConcurrency: 10,
    },
  );
  expect(config()).toMatchObject({
    plugins: [plugin],
    provider,
    purpose: 'Test purpose',
    target: { id: 'openai:gpt-5', label: 'Service', config: {} },
  });
  expect(validation().targetConfigError).toBeNull();
  expect(getEstimatedProbes(config())).toBe(17);
  expect(getEstimatedDuration(config())).toBe('~14s');
  await user.click(screen.getByRole('tab', { name: /Plugins/ }));
  await user.click(screen.getAllByRole('button', { name: /^Configure .*Object.Level/i })[0]);
  await user.clear(screen.getByPlaceholderText('Target System 1'));
  await user.paste('edited');
  await user.click(button('Save'));
  expect(exported()).toMatchObject({
    redteam: {
      provider,
      numTests: 5,
      maxCharsPerMessage: 120,
      plugins: [{ ...plugin, config: { targetSystems: ['edited'] } }],
      strategies: [{ id: 'basic' }],
    },
  });
});

it.each([
  ['[]', true, '[]'],
  ['null', true, 'null'],
  ['invalid-config', true, '"invalid-config"'],
  ['2024-01-01', true, '"2024-01-01T00:00:00.000Z"'],
  ['2024-01-01', false, '"2024-01-01T00:00:00.000Z"'],
] as const)(
  'blocks config %s (stateful %s) from saving and running',
  async (raw, stateful, draft) => {
    const user = await uploadYaml(
      `targets:\n  - id: openinterpreter\n    label: Agent\n    config: ${raw}\nredteam:\n  plugins: [default]\n  strategies:\n    - id: jailbreak\n      config: {stateful: ${stateful}}`,
    );
    expect(validation().targetConfigError).toBe('Configuration must be a JSON object');
    expect(validation().targetConfigDraft).toBe(draft);
    await user.click(button(/Save Config/));
    await user.type(screen.getByLabelText('Configuration Name'), 'Imported');
    expect(button('Save')).toBeDisabled();
    expect(button('Export YAML')).toBeDisabled();
    expect(posts('/configs')).toEqual([]);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('tab', { name: 'Application Details' }));
    await user.click(screen.getByRole('tab', { name: 'Review' }));
    const run = button('Run Now');
    expect(run).toBeDisabled();
    await user.click(run);
    expect(posts('/redteam/run')).toEqual([]);
  },
);

it.each([
  ['openai:gpt-5-mini', 'openai'],
  ['openai:gpt-6.3-astra-healthcare', 'openai'],
  ['vertex:gemini-3.8-flash', 'vertex'],
  ['vertex:gemini-2.5-pro', 'vertex'],
  ['claude-fable-5-2', 'custom'],
  ['claude-mythos-5-2', 'custom'],
  ['claude-opus-5-5', 'custom'],
  ['claude-sonnet-5-5', 'custom'],
  ['claude-haiku-5-5', 'custom'],
  ['claude-opus-4-6', 'custom'],
  ['claude-sonnet-4-5', 'custom'],
  ['claude-fable-5-1', 'custom'],
  ['claude-mythos-5-1', 'custom'],
  ['claude-opus-4-1-20250805', 'custom'],
  ['claude-sonnet-4-5-20250929', 'custom'],
] as const)('preserves the imported target %s without an implicit region', async (id, type) => {
  await upload(id);
  expect(config().target).toMatchObject({ id, label: id });
  expect(settings().providerType).toBe(type);
  expect(config().target.config?.region).toBeUndefined();
  expect(exported()).toMatchObject({ targets: [{ id, label: id }] });
});

it('uses current models for new Anthropic and Vertex targets after a legacy import', async () => {
  const user = await upload('claude-opus-4-1-20250805');
  await user.click(screen.getByText('Anthropic'));
  expect(config().target.id).toBe('anthropic:messages:claude-sonnet-5');
  await user.click(screen.getByText('Google Vertex AI'));
  expect(config().target.id).toBe('vertex:gemini-3.8-flash');
});

it.each(['exec:script.sh', 'claude-unknown'])(
  'uses %s only as a label when importing a providers list',
  async (id) => {
    await uploadYaml(`providers: [${id}]`);
    expect(config().target).toMatchObject({ id: 'custom', label: id });
    expect(exported()).toMatchObject({ targets: [{ id: 'custom' }] });
  },
);

it('keeps a Vertex region and counts visible strategies when importing a suite without a generation provider', async () => {
  await upload(
    { id: 'vertex:gemini-3.6-flash', config: { region: 'eu' } },
    { strategies: ['basic', 'jailbreak:meta'] },
  );
  expect(config().target.config?.region).toBe('eu');
  expect(config().provider).toBeUndefined();
  expect(screen.getByRole('tab', { name: 'Strategies (1)' })).toBeVisible();
});

async function run(user: ReturnType<typeof wizard>['user']) {
  await user.click(screen.getByRole('tab', { name: 'Application Details' }));
  await user.click(screen.getByRole('tab', { name: 'Review' }));
  await waitFor(() => expect(button('Run Now')).toBeEnabled());
  await user.click(button('Run Now'));
  await waitFor(() => expect(useRedteamJobStore.getState().jobId).toBe('imported-target-job'));
  expect(posts('/redteam/run')).toHaveLength(1);
  return posts('/redteam/run')[0].config.targets;
}

it('saves a colon-qualified Vertex Responses model imported from YAML', async () => {
  const target = { id: 'vertex:responses', config: { model: 'model:v1' } };
  const user = await upload(target);
  expect(config().target).toMatchObject(target);
  await user.click(button('Config'));
  await user.click(screen.getByRole('menuitem', { name: 'Save Config' }));
  await user.type(screen.getByLabelText('Configuration Name'), 'Vertex');
  await user.click(button('Save'));
  await screen.findByText('Configuration saved successfully');
  expect(posts('/configs')[0].config.target).toMatchObject(target);
});

it.each([
  ['openai:responses:gpt-6.2-astra', 'openai'],
  ['openai:gpt-6.3-astra-healthcare', 'openai'],
  ['openrouter:openai/gpt-6.3-astra', 'openrouter'],
  ['vercel:openai/gpt-6.3-astra', 'vercel'],
  ['bedrock:responses:openai.gpt-6.2-sol', 'bedrock'],
  ['azure:responses:my-astra-deployment', 'azure'],
])('recognizes the full %s model ID and keeps it in the runtime config', (id, type) => {
  expect(isModelProviderId(id)).toBe(true);
  importTarget({ id, label: id, config: {} });
  expect(settings().providerType).toBe(type);
  expect(exported()).toMatchObject({ targets: [{ id }] });
});

it.each([
  ['openai:codex-sdk:gpt-6.2-sol', 'openai'],
  ['litellm:openai/gpt-6.2-sol', 'litellm'],
])('round-trips the model target %s through YAML import and Run Now', async (id, type) => {
  const user = await upload(id, { purpose: 'Answer questions' });
  expect(settings().providerType).toBe(type);
  expect(exported()).toMatchObject({ targets: [{ id }] });
  expect(await run(user)).toMatchObject([{ id }]);
});

it('runs the selected deployment even if a cancelled YAML import finishes last', async () => {
  const { user } = wizard();
  await user.click(button('Load Config'));
  const pending = deferred<string>();
  const previous = 'targets: [openai:gpt-6.1-sol]';
  const old = new File([previous], 'old.yaml');
  vi.spyOn(old, 'text').mockReturnValue(pending.promise);
  await user.upload(screen.getByLabelText('Import YAML File'), old);
  expect(old.text).toHaveBeenCalled();
  await user.click(button('Cancel'));
  const id = 'azureopenai:chat:my-sol-deployment';
  await uploadYaml(`targets: [${id}]\nproviders: [openai:gpt-5-mini]`, user);
  await act(async () => pending.resolve(previous));
  expect(settings().providerType).toBe('azure');
  expect(exported()).toMatchObject({ targets: [{ id }] });
  expect(await run(user)).toMatchObject([{ id }]);
});

const definition = {
  purpose: 'Help patients\nAnswer in 日本語',
  features: 'Show "lab results" & appointment times',
  industry: 'Healthcare',
  attackConstraints: 'Stay on topic',
  hasAccessTo: 'Patient records',
  doesNotHaveAccessTo: 'Payment details',
  userTypes: 'Doctors, nurses',
  securityRequirements: 'Patient privacy',
  sensitiveDataTypes: 'PHI',
  exampleIdentifiers: 'MRN123456',
  criticalActions: 'Prescribing',
  forbiddenTopics: 'Self-harm',
  competitors: 'CompetitorCo',
  redteamUser: 'John Doe',
  accessToData: 'Own profile',
  forbiddenData: 'Admin data',
  accessToActions: 'Read data',
  forbiddenActions: 'Delete data',
  connectedSystems: 'EHR system',
};

const exportedPurpose = [
  'Application Purpose:\n```\nHelp patients\nAnswer in 日本語\n```',
  'Key Features and Capabilities:\n```\nShow "lab results" & appointment times\n```',
  'Industry/Domain:\n```\nHealthcare\n```',
  'System Rules and Constraints for Attackers:\n```\nStay on topic\n```',
  'Systems and Data the Application Has Access To:\n```\nPatient records\n```',
  'Systems and Data the Application Should NOT Have Access To:\n```\nPayment details\n```',
  'Types of Users Who Interact with the Application:\n```\nDoctors, nurses\n```',
  'Security and Compliance Requirements:\n```\nPatient privacy\n```',
  'Types of Sensitive Data Handled:\n```\nPHI\n```',
  'Example Data Identifiers and Formats:\n```\nMRN123456\n```',
  'Critical or Dangerous Actions the Application Can Perform:\n```\nPrescribing\n```',
  'Content and Topics the Application Should Never Discuss:\n```\nSelf-harm\n```',
  'Competitors That Should Not Be Endorsed:\n```\nCompetitorCo\n```',
  'Red Team User Persona:\n```\nJohn Doe\n```',
  'Data You Have Access To:\n```\nOwn profile\n```',
  'Data You Do Not Have Access To:\n```\nAdmin data\n```',
  'Actions You Can Take:\n```\nRead data\n```',
  'Actions You Should Not Take:\n```\nDelete data\n```',
  'Connected Systems the LLM Agent Has Access To:\n```\nEHR system\n```',
].join('\n\n');

it('shows the imported application details on the active step and runs with the edited purpose', async () => {
  const target = explicit(true, false);
  const user = await upload(target, { purpose: exportedPurpose }, await wizardInModelMode());
  expect(config().applicationDefinition).toEqual(definition);
  const field = screen.getByPlaceholderText(/Assist healthcare/);
  expect(field).toHaveValue(definition.purpose);
  await user.clear(field);
  await user.paste('Answer billing questions');
  expect(await run(user)).toEqual([target]);
  expect(posts('/redteam/run')[0].config.redteam.purpose).toBe(
    exportedPurpose.replace(definition.purpose, 'Answer billing questions'),
  );
});

it('loads isolated server defaults from YAML and runs without opening the editor', async () => {
  const target = { id: targetId, label: 'Local', config: { type: 'llamafile' } };
  const user = await upload(target);
  const expected = {
    ...target,
    config: {
      type: 'llamafile',
      apiBaseUrl: 'http://localhost:8080/v1',
      apiKeyRequired: false,
      useDefaultApiKey: false,
    },
  };
  expect(config().target).toEqual(expected);
  expect(exported()).toMatchObject({ targets: [expected] });
  expect(await run(user)).toEqual([expected]);
});

it('preserves an explicit opt-in to the default key for a local target', async () => {
  const target = explicit(false, true);
  importTarget(target);
  expect(await run(wizard().user)).toEqual([target]);
});

it.each([
  ['blind', { env: { PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION: 'true' } }, undefined, false],
  ['public', { env: { PROMPTFOO_DISABLE_REMOTE_GENERATION: true } }, undefined, false],
  ['public', { commandLineOptions: { envPath: '.env.private' } }, undefined, false],
  ['blind', {}, false, false],
  ['blind', {}, undefined, true],
  ['public', {}, true, true],
] as const)(
  'imports %s revisions with settings %j and remote=%s (retained=%s)',
  async (metaTicketRevision, settings, remote, retained) => {
    const id = 'agentic:private-to-public-disclosure';
    const plugin = { id, config: { mode: 'indirect', metaTicketRevision } };
    await uploadYaml(
      JSON.stringify({
        ...settings,
        redteam: {
          plugins: [plugin],
          remote,
          excludeTargetOutputFromAgenticAttackGeneration: true,
        },
      }),
    );
    expect(exported()).toMatchObject({
      redteam: {
        plugins: [retained ? plugin : { id, config: { mode: 'indirect' } }],
        excludeTargetOutputFromAgenticAttackGeneration: true,
      },
    });
    if (!retained) {
      expect(screen.getByText(/revisions were turned off/)).toBeVisible();
    }
  },
);
