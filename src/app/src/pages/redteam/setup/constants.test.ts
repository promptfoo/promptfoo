import { expect, it } from 'vitest';
import { requiresPluginConfig } from './constants';

it('requires dedicated setup for indirect injection and prompt extraction', () => {
  const plugins = [
    'indirect-prompt-injection',
    'prompt-extraction',
    'bola',
    'harmful:hate',
    'policy',
    'intent',
    '',
  ];
  expect(plugins.filter(requiresPluginConfig)).toEqual([
    'indirect-prompt-injection',
    'prompt-extraction',
  ]);
});
