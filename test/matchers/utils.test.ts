import { expect, it, onTestFinished } from 'vitest';
import cliState from '../../src/cliState';
import { getRemoteGradingContext } from '../../src/matchers/providers';
import { renderLlmRubricPrompt } from '../../src/matchers/rubric';
import { mockProcessEnv } from '../util/utils';

it('uses the selected cloud target, including an empty selection, before the configured target', () => {
  const config = { providers: ['promptfoo://provider/configured'] };
  const resolve = (selection?: string[]) =>
    cliState.withConfig(config, getRemoteGradingContext, selection);
  expect(resolve()).toEqual({ targetId: 'configured' });
  expect(resolve(['promptfoo://provider/selected'])).toEqual({ targetId: 'selected' });
  expect(resolve([])).toEqual({});
});

it('renders nested objects as JSON by default and supports direct property access on opt-out', async () => {
  const vars = { product: { name: 'lamp' }, items: [{ price: 9 }, 'label', { price: 0 }] };
  const render = (template: string) => renderLlmRubricPrompt(template, vars);
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_OBJECT_STRINGIFY: undefined }));
  expect(await render('{{product}}')).toBe('{"name":"lamp"}');
  const items = await render('{{items}}');
  expect(items).toMatch(/\{"price":9\}.*label.*\{"price":0\}/);
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_OBJECT_STRINGIFY: 'true' }));
  expect(await render('{{product.name}} costs {{items[2].price}}')).toBe('lamp costs 0');
});
