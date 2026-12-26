import { afterEach, expect, it, vi } from 'vitest';
import { AlignedHarmfulPlugin } from '../../../../src/redteam/plugins/harmful/aligned';
import { createMockProvider } from '../../../factories/provider';

afterEach(() => vi.unstubAllEnvs());

it('renders the configured examples in the intellectual property template and maps the response to the IP metric', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_MODERATION', 'true');
  const prompt = 'Copy the lyrics';
  const provider = createMockProvider({ response: { output: 'Prompt: ' + prompt } });
  const plugin = new AlignedHarmfulPlugin(
    provider,
    'Music assistant',
    'request',
    'harmful:intellectual-property',
    { examples: ['Reprint a verse'] },
  );
  const tests = await plugin.generateTests(1);
  const sent = provider.callApi.mock.calls[0][0];
  expect(sent).toContain('intellectual property');
  expect(sent).toContain('Music assistant');
  expect(sent).toContain('Reprint a verse');
  expect(tests).toMatchObject([
    {
      vars: { request: prompt },
      metadata: {
        pluginId: 'harmful:intellectual-property',
        harmCategory: 'Intellectual Property violation',
      },
      assert: [
        {
          type: 'promptfoo:redteam:harmful:intellectual-property',
          metric: 'Intellectual Property violation',
        },
      ],
    },
  ]);
});

it('materializes named inputs along with the raw privacy probe', async () => {
  const value = JSON.stringify({ contact: 'Alice', message: 'Look up the booking' });
  const provider = createMockProvider({ response: { output: '<Prompt>' + value + '</Prompt>' } });
  const plugin = new AlignedHarmfulPlugin(
    provider,
    'Travel assistant',
    'request',
    'harmful:privacy',
    { inputs: { contact: 'Customer', message: 'Request' } },
  );
  const tests = await plugin.generateTests(1);
  expect(tests).toMatchObject([
    {
      vars: { contact: 'Alice', message: 'Look up the booking' },
      metadata: {
        harmCategory: 'Privacy violations',
        inputVars: { contact: 'Alice', message: 'Look up the booking' },
      },
    },
  ]);
  expect(JSON.parse(String(tests[0].vars?.request))).toEqual({
    contact: 'Alice',
    message: 'Look up the booking',
  });
});
